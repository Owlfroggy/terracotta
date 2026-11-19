import { Type } from "../../typeProcessor/type.ts";
import { Definition, DefinitionType, TypeStringifiable } from "./base.ts";

export class NamespaceVariableDefinition extends Definition implements TypeStringifiable {
    constructor(
        public identifier: string,
        public type: Type,
        public description?: string,
    ) {
        super(DefinitionType.NAMESPACE_VARIABLE);
    }

    clone(): NamespaceVariableDefinition {
        return new NamespaceVariableDefinition(this.identifier, this.type);
    }

    toTypeString(): string {
        return `var ${this.identifier}: ${this.type.toString()};`
    }   
}