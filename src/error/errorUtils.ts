import { ASTNode } from "../ast/astNode.ts";
import { AccessExpression, CallExpression } from "../ast/expression.ts";
import { FunctionStatement } from "../ast/statement.ts";

export function getImprovedErrorNode(node: ASTNode) {
    // when calling an access chain, only highlight the last function's name in errors
    if (node instanceof CallExpression) {
        if (node.callee instanceof AccessExpression) {
            return node.callee.propertyName;
        } else {
            return node.callee;
        }
    } else if (node instanceof FunctionStatement) {
        return node.name;
    }
    return node;
}