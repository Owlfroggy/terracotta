import { ASTNode } from "../../ast/astNode.ts";
import { NamespaceVariableStatement } from "../../ast/statement.ts";
import { Type } from "../../typeProcessor/type.ts";
import { Definition, DefinitionType, TypeStringifiable, UserDefinable } from "./base.ts";

export class NamespaceVariableDefinition extends Definition implements TypeStringifiable, UserDefinable {
    astNode?: NamespaceVariableStatement | undefined;

    constructor(
        public identifier: string,
        public type: Type,
        public description?: string,
    ) {
        super(DefinitionType.NAMESPACE_VARIABLE);
    }

    clone(): NamespaceVariableDefinition {
        // TODO(namespaces): when default value is made into a proper part of the def, 
        // ast node should not be cloned here anymore. cloning ast node is a bandaid fix!!
        return new NamespaceVariableDefinition(this.identifier, this.type).withASTNode(this.astNode!);
    }

    withASTNode(astNode: NamespaceVariableStatement): this {
        this.astNode = astNode;
        return this;
    }

    toTypeString(): string {
        return `var ${this.identifier}: ${this.type.toString()};`
    }   
}