import { ASTNode } from "../../ast/astNode.ts";
import { NamespaceTypeExpression } from "../../ast/expression.ts";
import { NamespaceStatement, SchemaStatement } from "../../ast/statement.ts";
import { slog } from "../../languageServer/logging.ts";
import { NamespaceTypeData, Type } from "../../typeProcessor/type.ts";
import { TypeProcessor } from "../../typeProcessor/typeProcessor.ts";
import { dirWithoutRelations } from "../../util/debug.ts";
import { CodeBlock } from "../codeBlock.ts";
import { CodeValue, NamespaceValue, VariableValue } from "../codeValue.ts";
import { Definition, DefinitionType, TypeStringifiable, UserDefinable } from "../definition/base.ts";
import { FunctionDefinition } from "../definition/function.ts";

interface NamespaceDefinitionFlags {
	isRoot?: boolean,

	/**
	 * Will be true for the special namespace definition used in namespace types which
	 * take in any type of namespace e.g. `namespace` without any `{}`
	 */
	acceptsAnything?: boolean,

	/**
	 * This should only be true if this namespace exists in a way that can be dynamically 
	 * accessed at runtime (via %var or some other equivalent method).
	 * 
	 * If true, `NamespaceValue`s with this definition will be tangible
	 */
	isReferenceable?: boolean,
    /**
     * If true, this definition does not reference a known namespace and instead serves as
     * a type that could be used to access any number of compatible namespaces
     */
    isVirtual?: boolean,
	/**
	 * True if this namespace is attached to a type
	 */
	isType?: boolean,
	/**
	 * If true, users will be unable to add members to this namespace
	 */
	isClosed?: boolean,
}

export class NamespaceDefinition extends Definition implements TypeStringifiable, UserDefinable {
	static ACCEPTS_ANYTHING: NamespaceDefinition = new NamespaceDefinition("<internal namespace>").withFlags({acceptsAnything: true, isReferenceable: true, isVirtual: true});

	members: { [identifier: string]: Definition[]; } = {}

	// TODO: this pattern should eventually be moved away from
	functions: { [identifier: string]: FunctionDefinition[] } = {};
	processes: { [identifier: string]: FunctionDefinition[] } = {};
	namespaces: { [identifier: string]: NamespaceDefinition[] } = {};

	flags: NamespaceDefinitionFlags = {};

	/** 
	 * This will only be set for namespaces that have their schema defined by
	 * a schema statement that exists as a direct child.
	 * 
	 * When trying to get the schema that *applies* to any given namespace, use
	 * `getSchemaNamespace()` first since that takes ancestors' schema definitions into account
	 */
	schema: Type | null;
	/** All schema statements in the namespace */
	schemaStatements: SchemaStatement[] = [];

	astNode: (NamespaceStatement | NamespaceTypeExpression)[] = [];

	constructor(
		public identifier: string,
		public nameFunction: FunctionDefinition | null = null
	) {
		super(DefinitionType.NAMESPACE);
	}

	/** 
	 * This also clones all members and thus may be expensive.
	 * 
	 * This does NOT clone any definitions used inside the schema type; the clone will reference the same definitions as the old
	 * 
	 * NOTE: If there were multiple members under a single key, ONLY the first of those members will make it into the clone!
	 */
	clone(): NamespaceDefinition {
		let c = new NamespaceDefinition(this.identifier,this.nameFunction?.clone());
		c.flags = structuredClone(this.flags);
		c.schema = this.schema;
		for (const [k, d] of this.iterateMembers()) {
			c.addMember(k, d.clone());
		}
		return c;
	}

	withFlags(flags: NamespaceDefinitionFlags): this {
        this.flags = flags;
        return this;
    }

	/** 
	 * NOTE: this ADDs `astNode` to this namespace definition alongside other previously 
	 * added ast nodes. unlike other definition types, this will NOT replace an existing ast node.
	 */
	withASTNode(astNode: NamespaceStatement | NamespaceTypeExpression): this {
		this.astNode.push(astNode);
		return this;
	}

	addMembersFromEntries(members: [identifier: string, member: Definition][], cloneAll?: boolean): this {
		for (const [identifier, member] of members) {
			let m = cloneAll ? member.clone() : member;
			this.addMember(identifier, m);
		}
		return this;
	}
	addMembersFromObject(members: {[identifier: string]: Definition}, cloneAll?: boolean): this {
		for (const [identifier, member] of Object.entries(members)) {
			let m = cloneAll ? member.clone() : member;
			this.addMember(identifier, m);
		}
		return this;
	}
	getPath(): string[] {
		let out: string[] = [];
		let n: NamespaceDefinition | null = this;
		while (n != null && !n.flags.isRoot) {
			out.unshift(n.identifier);
			n = n.parent;
		}
		return out;
	}
	/** Gets the path as one string, with each segment separated by the delimiter */
	getStringifiedPath(delimiter: string = "."): string {
		return this.getPath().join(delimiter);
	}
	// TODO(namespaces): investigate whether or not hashes can be used instead of paths here
	// it would only work with schemaless namespaces but still
	getPrefix(): string {
		if (this.flags.isRoot) return "";
		return "@__TC_NSM_"+this.getStringifiedPath(".")+"_"
	}
	addMember(identifier: string, member: Definition) {
		// TODO: use full namespace paths
		if (member == this) {
			throw new Error(`Attempted to add namespace '${this.getStringifiedPath()}' to itself.`)
		}
		if (member.parent != null) {
			throw new Error(`Attempted to add member '${identifier}' (${member.constructor.name}) to namespace '${this.getStringifiedPath()}' but it already had a parent (old parent: '${member.parent.getStringifiedPath()}')`)
		}
		
		member.parent = this;

		if (!(identifier in this.members)) 
			this.members[identifier] = [];
		this.members[identifier].push(member);

		if (member instanceof FunctionDefinition) {
			const category = member.flags?.isProcess ? "processes" : "functions";
			if (!(identifier in this[category]))
				this[category][identifier] = [];
			this[category][identifier].push(member);
		}

		if (member instanceof NamespaceDefinition) {
			if (!(identifier in this.namespaces))
				this.namespaces[identifier] = [];
			this.namespaces[identifier].push(member);
		}
	}

	// TODO(namespaces): update uses of getMember() and `in` that could instead be using this
	hasMember(identifier: string): boolean {
		return identifier in this.members;
	}

	getMember(identifier: string): Definition | undefined {
		return this.members[identifier]?.[0];
	}

	getMemberOfType<T extends Definition>(identifier: string, memberType: new (...args: any[]) => T): T | undefined {
		let members = this.members[identifier];
		if (!members) return undefined;
		for (const m of members) {
			if (m instanceof memberType) {
				return m;
			}
		}
		return undefined;
	}

	/** 
	 * If a schema applies to the namespace, returns the ancestor 
	 * namespace where that schema is defined. Read `.schema` of
	 * the namespace returned by this function to access the schema
	 * itself.
	 * 
	 * Returns null if no schema applies to this namespace 
	 */
	getSchemaNamespace(): (NamespaceDefinition & {schema: Type}) | null {
		let n: NamespaceDefinition | null = this;
		while (n && !n.schema) {
			n = n.parent;
		}
		return (n as NamespaceDefinition & {schema: Type}) ?? null;
	}
	/** 
	 * Gets the type that any given member is expected to be
	 * according to the namespace's defined schema
	 * 
	 * If no schema is defined, this will return null
	 */
	getSchemaTypeOfMember(memberName: string): Type | null {
		let pathToTraverse: string[] = [memberName];
		let schemaNamespace: NamespaceDefinition | null = this;
		while (schemaNamespace && !schemaNamespace.schema) {
			pathToTraverse.unshift(schemaNamespace.identifier);
			schemaNamespace = schemaNamespace.parent;
		}

		// first level is "automatically" traversed, the schema itself represents the type of the first level
		pathToTraverse.splice(0,1);

		let schema = schemaNamespace?.schema;
		if (!schema) return null;
		
		// drill down in the schema to get to the part that represents this namespace
		for (let segment of pathToTraverse) {
			if (schema?.matches(Type.namespace)) {
				schema = schema.getMemberType(segment);
			} else {
				return null;
			}
		}
		return schema ?? Type.void;
	}

	/**
	 * Gets the schema type that applies to this namespace, taking into account
	 * schemas defined in ancestor namespaces
	 * 
	 * If no schema is defined, this will return null
	 */
	getSchemaType() {
		if (!this.parent) return null;
		return this.parent.getSchemaTypeOfMember(this.identifier);
	}

	*iterateMembers(): Generator<[identifier: string, member: Definition]> {
		for (const [identifier, members] of Object.entries(this.members)) {
			yield [identifier, members[0]];
		}
	}

	isGlobalNamespace(): boolean {
		return this.parent == null;
	}

	/** 
	 * Note: In addition to doing the ancestor check, 
	 * this returns true if `this == possibleDescendant`
	 * and returns false if `possibleDescendant == null`
	 */
	isAncestorOf(possibleDescendant: NamespaceDefinition | null): boolean {
		while (possibleDescendant != null) {
			if (this == possibleDescendant) return true;
			possibleDescendant = possibleDescendant.parent;
		}
		return false;
	}

	toTypeString(flags?: {includeName?: boolean}): string {
		if (this.flags.isClosed) return "namespace";
		let displayName = "";
		if (flags?.includeName && !this.identifier.startsWith("<")) { // bandaid fix of the century
			displayName = ` ${this.identifier}`;
		}
		let output = `namespace${displayName}{`
		if (this.schema) output += `schema: ${this.schema?.toString()}; `;
		for (const [k, m] of this.iterateMembers()) {
			if (m instanceof FunctionDefinition) {
				if (m.signatures.length != 1) continue;
				let params = m.signatures[0].params;
				output += `${m.flags.isProcess?"process":"function"} ${k}(${params.map(p => p.type).join(", ")})${m.flags.isProcess?'':`: ${m.defaultReturnType.toString()}`}`
			} else if (m.isNamespaceDefinition()) {
				output += m.toTypeString({includeName: true});
			} else if (m.isTypeStringifiable()) {
				output += m.toTypeString();
			}
			output += "; ";
		}
		output = output.trimEnd()
		if (output.charAt(output.length-1) == ";") 
			output = output.slice(0,output.length-1);
		return output+"}";
	}
}