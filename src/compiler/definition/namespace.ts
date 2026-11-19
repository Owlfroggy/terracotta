import { dirWithoutRelations } from "../../util/debug.ts";
import { Definition, DefinitionType, TypeStringifiable } from "../definition/base.ts";
import { FunctionDefinition } from "../definition/function.ts";

export class NamespaceDefinition extends Definition implements TypeStringifiable {
	members: { [identifier: string]: Definition[]; } = {}

	// TODO: this pattern should eventually be moved away from
	functions: { [identifier: string]: FunctionDefinition[] } = {};
	processes: { [identifier: string]: FunctionDefinition[] } = {};
	namespaces: { [identifier: string]: NamespaceDefinition[] } = {};

	constructor(
		public identifier: string,
		public nameFunction: FunctionDefinition | null = null
	) {
		super(DefinitionType.NAMESPACE);
	}

	/** CURRENTLY UNIMPLEMENTED!! */
	clone(): NamespaceDefinition {
		throw new Error("NamespaceDefinition.clone() is currently unimplemented.")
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
		while (n != null && n.parent != null) {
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
		if (this.parent == null) return "";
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
		let output = 'namespace{'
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