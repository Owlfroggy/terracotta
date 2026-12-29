import { ASTNode } from "../../ast/astNode.ts";
import type { FunctionDefinition } from "./function.ts";
import type { NamespaceDefinition } from "./namespace.ts";
import { NamespaceVariableDefinition } from "./namespaceVariable.ts";
import type { PropertyDefinition } from "./property.ts";
import type { ValueDefinition } from "./value.ts";

export enum DefinitionType {
  FUNCTION,
  VALUE,
  PROPERTY,
  NAMESPACE,
  NAMESPACE_VARIABLE,
}

export interface TypeStringifiable {
  toTypeString(flags?: {[key: string]: boolean | undefined}): string
}

export interface UserDefinable {
  astNode?: ASTNode | ASTNode[];
  withASTNode(astNode: ASTNode): this
}

export abstract class Definition {
  parent: NamespaceDefinition | null;

  protected constructor(
    public readonly definitionType: DefinitionType,
  ) {}

  isFunctionDefinition(this: Definition): this is FunctionDefinition {
    return this.definitionType === DefinitionType.FUNCTION;
  }

  isValueDefinition(this: Definition): this is ValueDefinition {
    return this.definitionType === DefinitionType.VALUE;
  }

  isPropertyDefinition(this: Definition): this is PropertyDefinition {
    return this.definitionType === DefinitionType.PROPERTY;
  }

  isNamespaceDefinition(this: Definition): this is NamespaceDefinition {
    return this.definitionType === DefinitionType.NAMESPACE;
  }

  isNamespaceVariableDefinition(this: Definition): this is NamespaceVariableDefinition {
    return this.definitionType === DefinitionType.NAMESPACE_VARIABLE;
  }

  isTypeStringifiable(this: Definition): this is TypeStringifiable {
    return "toTypeString" in this && typeof this.toTypeString == "function";
  }

  isUserDefinable(this: Definition): this is UserDefinable {
    // return "astNode" in this && (this.astNode instanceof ASTNode || this.astNode == undefined)
    return "astNode" in this;
  }

  /** 
   * Creates a copy of this Definition that is its own distinct object
   * 
   * The copy will have its parent set to `null` and will not have any attached AST nodes.
   */
  abstract clone(): Definition
}