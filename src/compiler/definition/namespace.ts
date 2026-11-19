import { dirWithoutRelations } from "../../util/debug.ts";
import { Definition, DefinitionType, TypeStringifiable } from "../definition/base.ts";
import { FunctionDefinition } from "../definition/function.ts";

interface NamespaceDefinitionFlags {
	isRoot?: boolean,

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
}

export class NamespaceDefinition extends Definition implements TypeStringifiable {
	members: { [identifier: string]: Definition[]; } = {}

	// TODO: this pattern should eventually be moved away from
	functions: { [identifier: string]: FunctionDefinition[] } = {};
	processes: { [identifier: string]: FunctionDefinition[] } = {};
	namespaces: { [identifier: string]: NamespaceDefinition[] } = {};

	flags: NamespaceDefinitionFlags = {};

	constructor(
		public identifier: string,
		public nameFunction: FunctionDefinition | null = null
	) {
		super(DefinitionType.NAMESPACE);
	}

	/** 
	 * This also clones all members and thus may be expensive
	 * 
	 * NOTE: If there were multiple members under a single key, ONLY the first of those members will make it into the clone!
	 */
	clone(): NamespaceDefinition {
		let c = new NamespaceDefinition(this.identifier,this.nameFunction?.clone());
		c.flags = structuredClone(this.flags);
		for (const [k, d] of this.iterateMembers()) {
			c.addMember(k, d.clone());
		}
		return c;
	}

	withFlags(flags: NamespaceDefinitionFlags): this {
        this.flags = flags;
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

	*iterateMembers(): Generator<[identifier: string, member: Definition]> {
		for (const [identifier, members] of Object.entries(this.members)) {
			yield [identifier, members[0]];
		}
	}

	isGlobalNamespace(): boolean {
		return this.parent == null;
	}

	toTypeString(): string {
		let displayName = "";
		if (!this.identifier.startsWith("<")) { // bandaid fix of the century
			displayName = ` ${this.identifier}`;
		}
		let output = `namespace${displayName}{`
		for (const [k, m] of this.iterateMembers()) {
			if (m instanceof FunctionDefinition) {
				if (m.signatures.length != 1) continue;
				let params = m.signatures[0].params;
				output += `function ${k}(${params.map(p => p.type).join(", ")}): ${m.defaultReturnType.toString()}`
			} else if (m.isTypeStringifiable()) {
				output += m.toTypeString() + " ";
			}
		}
		output = output.trimEnd()
		return output+"}";
	}
}