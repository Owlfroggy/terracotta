import * as rpc from "vscode-jsonrpc/node.js"
import * as AD from "../df/actiondump.ts"
import * as fs from "node:fs/promises"
import { CompletionItem, CompletionList, InitializeResult, MessageType, TextDocumentSyncKind, InitializeParams, CompletionParams, SignatureHelpParams, FileOperationRegistrationOptions, DefinitionParams, CreateFilesParams, RenameFilesParams, DeleteFilesParams, DidOpenTextDocumentParams, DidChangeTextDocumentParams, DidCloseTextDocumentParams, DidChangeWatchedFilesParams, URI, CompletionItemKind, SignatureInformation, SignatureHelp, MarkupContent, HoverParams, Hover, Location, FileChangeType, CompletionItemTag, SemanticTokensParams, SemanticTokenTypes, DidChangeConfigurationNotification, InsertTextMode, InsertTextFormat } from "vscode-languageserver";
import { TrackedDocument } from "./trackedDocument.ts";
import { WorkspaceManager } from "./workspaceManager.ts";
import { ASTNode } from "../ast/astNode.ts";
import { AccessExpression, AtomicExpression, BinaryExpression, BracketedAccessExpression, CallExpression, CallOrStartExpression, ChunkExpression, Expression, FunctionTypeExpression, GroupExpression, ListExpression, MissingExpression, MultiTypeAssignmentExpression, NamespacePathExpression, NamespaceTypeExpression, ParameterExpression, SelectionExpression, TypeAssignmentExpression, TypeExpression, VariableExpression } from "../ast/expression.ts";
import { DictTypeData, FuncTypeData, MultiValueTypeData, NamespaceTypeData, Type } from "../typeProcessor/type.ts";
import { EnvironmentFrame, isVariableEntry, TypeProcessor, VariableEntry, VariableId, VariableScope } from "../typeProcessor/typeProcessor.ts";
import { AssignmentStatement, EventStatement, ExpressionStatement, ForStatement, FunctionStatement, ImportStatement, NamespaceStatement, NamespaceVariableStatement, RepeatStatement, SchemaStatement } from "../ast/statement.ts";
import { HeaderType, tcEventToDf } from "../compiler/codeCompiler.ts";
import { StringExtraData, Token, TokenType } from "../ast/token.ts";
import { getActionDocumentation, getDFParamString, getEventDocumentation, getValueDocumentation, sortNodesByFileAndPos, visualizeNodeAncestors } from "./utils.ts";
import { expressionizeIfBlock, getAllowedParticleFields, isIdentifier, valueToTCString } from "../util/utils.ts";
import { DFCodeblockName, DFRank, tcTypeToDF } from "../df/constants.ts";
import { OVERRIDES } from "../data/overrides.ts";
import { BUILTIN_NAMESPACE_DEFAULT_STATES, FILTER_ACTIONS, REPEAT_ACTIONS, SELECT_ACTIONS } from "../compiler/namespace/builtins.ts";
import { posIndexIsInListElement, isForLoopActionCall, binaryIsNamedArgument, getExistingNamedArgs } from "../util/astUtils.ts";
import { brotliDecompress } from "node:zlib";
import { GLOBAL_SCOPE_INJECTIONS } from "../compiler/namespace/globalScopeInjections.ts";
import { CSND_CONSTRUCTOR, ITEM_CONSTRUCTOR, LITEM_CONSTRUCTOR, PAR_CONSTRUCTOR, POT_CONSTRUCTOR, SND_CONSTRUCTOR } from "../compiler/namespace/constructors.ts";
import { FunctionValue, StringValue } from "../compiler/codeValue.ts";
import { BLOCK_OR_ITEM_IDS, KEYWORDS, PAR_MATERIAL_FIELD_TYPES, PARTICLE_FIELD_DEFAULTS, TYPE_DESCRIPTIONS, VALID_ITEM_IDS } from "../data/constants.ts";
import { setSlogCallback, setSnotifCallback, slog } from "./logging.ts";
import { matchArgsToParams } from "../util/argValidation.ts";
import { COMPILE_START_PROCESS } from "../compiler/namespace/compileCallFunction.ts";
import { getNamespaceMemberType, methodizeParameterSignatures } from "../compiler/namespace/utils.ts";
import { TrackedScript } from "./trackedScript.ts";
import { TrackedItemLibrary } from "./trackedItemLibrary.ts";
import { MCNote } from "../util/note.ts";
import { convertDFValue } from "./valueConverter.ts";
import { ConditionDefinition, FunctionDefinition } from "../compiler/definition/function.ts";
import { ValueDefinition } from "../compiler/definition/value.ts";
import { PropertyDefinition } from "../compiler/definition/property.ts";
import { Definition } from "../compiler/definition/base.ts";
import { NamespaceDefinition } from "../compiler/definition/namespace.ts";
import { NamespaceVariableDefinition } from "../compiler/definition/namespaceVariable.ts";
import { existsSync } from "@std/fs/exists";
import { commentsToDocumentation } from "../ast/documenter.ts";

type ServerTCConfiguration = {
    dfRank: DFRank,
    rankBehavior: "crossOutInaccessible" | "hideInaccessible"
}

enum CompletionItemType {
    EVENT,
    TAG_NAME,
    TAG_OPTION,
}
type CompletionItemData = {
    type: CompletionItemType.EVENT,
    event: AD.Action
} | {
    type: CompletionItemType.TAG_NAME,
    tag: AD.Tag,
} | {
    type: CompletionItemType.TAG_OPTION,
    tag: AD.Tag,
    option: string,
}

let configuration: ServerTCConfiguration = {
    dfRank: DFRank.OVERLORD,
    rankBehavior: "crossOutInaccessible"
}

/**
 * NOTE: The item passed into this should have the string's raw contents as its label.
 * This function takes care of the stringification of said contents.
 * 
 * @param leaveIdentifiersAlone If existingNode is an identifier and the completion item's label can stay as an identifier, make no changes to this tiem
 */
function stringizeCompletionItem(item: CompletionItem, existingNode: ASTNode, doc: TrackedDocument, leaveIdentifiersAlone: boolean = false) {
    if (
        leaveIdentifiersAlone 
        && existingNode instanceof Token 
        && existingNode.type == TokenType.IDENTIFIER 
        && isIdentifier(item.label)
    ) return item;

    let extraStringData: StringExtraData | null = (existingNode instanceof Token && existingNode.type == TokenType.STRING_LITERAL) ? existingNode.getStringExtraData() : null;
    let stringified = valueToTCString(item.label, extraStringData?.quoteChar ?? '"');
    if (
        existingNode instanceof Token 
        && (existingNode.parent instanceof AtomicExpression || existingNode.parent instanceof CallOrStartExpression) 
        && extraStringData?.isClosed
    ) {
        item.textEdit = {
            range: {
                start: doc.indexToLinePosition(existingNode.startPos), 
                end: doc.indexToLinePosition(existingNode.endPos),
                // start: param.position,
                // end: param.position,
            },
            newText: stringified,
        };
        if (existingNode.type == TokenType.STRING_LITERAL) {
            item.filterText = stringified//extraData.quoteChar + stringified + extraData.quoteChar;
        }
    } else {
        item.insertText = valueToTCString(item.label);
    }
    return item;
}

function renderNamespaceTree(namespace: NamespaceDefinition, depth: number = 0): string {
    const builtinNamespaceNames = new Set(Object.keys(BUILTIN_NAMESPACE_DEFAULT_STATES));
    const seen = new Set<NamespaceDefinition>();
    const stack: [NamespaceDefinition, number][] = [[namespace, depth]];
    const lines: string[] = [];

    while (stack.length > 0) {
        const [current, currentDepth] = stack.pop()!;
        if (seen.has(current)) continue;
        seen.add(current);

        const indent = "  ".repeat(currentDepth);
        lines.push(`${indent}- ${current.getStringifiedPath()}`);

        const childNamespaces = Object.values(current.namespaces)
            .flat()
            .filter(child => child.identifier !== "#ROOT" && !builtinNamespaceNames.has(child.identifier));
        const nonNamespaceCount = Object.values(current.members)
            .flat()
            .filter(member => !(member instanceof NamespaceDefinition) && !builtinNamespaceNames.has(current.identifier))
            .length;

        if (nonNamespaceCount > 0 || childNamespaces.length > 0) {
            if (nonNamespaceCount > 0) {
                lines.push(`${indent}  - (+${nonNamespaceCount} members)`);
            }
            for (let i = childNamespaces.length - 1; i >= 0; i--) {
                stack.push([childNamespaces[i], currentDepth + 1]);
            }
        }
    }

    return lines.join("\n");
}

function renderSmallNamespaceMembers(namespace: NamespaceDefinition, depth: number = 0): string {
    const builtinNamespaceNames = new Set(Object.keys(BUILTIN_NAMESPACE_DEFAULT_STATES));
    const seen = new Set<NamespaceDefinition>();
    const stack: [NamespaceDefinition, number][] = [[namespace, depth]];
    const lines: string[] = [];

    while (stack.length > 0) {
        const [current, currentDepth] = stack.pop()!;
        if (seen.has(current)) continue;
        seen.add(current);

        const indent = "  ".repeat(currentDepth);
        const memberEntries = Object.entries(current.members)
            .filter(([_, members]) => members.every(member => !(member instanceof NamespaceDefinition)))
            .sort(([a], [b]) => a.localeCompare(b));
        const totalMembers = memberEntries.reduce((sum, [, members]) => sum + members.length, 0);

        if (current.identifier === "#ROOT" || (!builtinNamespaceNames.has(current.identifier) && current.identifier !== "#ROOT")) {
            lines.push(`${indent}- ${current.getStringifiedPath()} (${totalMembers} members)`);
            for (const [name, members] of memberEntries) {
                const memberLabel = members.length > 1 ? `${name} (${members.length})` : name;
                lines.push(`${indent}  - ${memberLabel}`);
            }
        }

        const childNamespaces = Object.values(current.namespaces)
            .flat()
            .filter(child => child.identifier !== "#ROOT" && !builtinNamespaceNames.has(child.identifier));
        for (let i = childNamespaces.length - 1; i >= 0; i--) {
            stack.push([childNamespaces[i], currentDepth + 1]);
        }
    }

    return lines.join("\n");
}

function generateNamespaceTreeCompletionItem(globalNamespace: NamespaceDefinition): CompletionItem {
    const tree = renderNamespaceTree(globalNamespace);
    const truncated = tree.length > 20000 ? `${tree.slice(0, 20000)}\n... (truncated)` : tree;
    return {
        label: "__debug_namespace_tree__",
        kind: CompletionItemKind.Reference,
        sortText: "\u0000__debug_namespace_tree__",
        documentation: {
            kind: "markdown",
            value: `\n\n\`\`\`text\n${truncated}\n\`\`\`\n`,
        },
    };
}

function generateSmallNamespaceMembersCompletionItem(globalNamespace: NamespaceDefinition): CompletionItem {
    const tree = renderSmallNamespaceMembers(globalNamespace);
    const truncated = tree.length > 20000 ? `${tree.slice(0, 20000)}\n... (truncated)` : tree;
    return {
        label: "__debug_small_namespace_members__",
        kind: CompletionItemKind.Reference,
        sortText: "\u0001__debug_small_namespace_members__",
        documentation: {
            kind: "markdown",
            value: `\n\n\`\`\`text\n${truncated}\n\`\`\`\n`,
        },
    };
}

function generateDefinitionCompletion(name: string, def: Definition, allowCallOrStartInersion: boolean = true): CompletionItem {
    let item: CompletionItem;
    let documentation: string = "";
    if (def instanceof FunctionDefinition) {
        // let isUnusable = !AD.RankCheck(tcConfig.dfRank,action?.RequiresRank!)
        // if (isUnusable && tcConfig.rankBehavior == "hideInaccessible") { return }
        item = {
            label: name,
            kind: (def instanceof ConditionDefinition) ? CompletionItemKind.Property : CompletionItemKind.Method,
            commitCharacters: ["("],
            data: {
                deprecationMessage: def.deprecationMessage
            },
        }
        if (def.autocompleteSortPrefix) {
            item.sortText = "z" + def.autocompleteSortPrefix + item.label;
        }
        if (allowCallOrStartInersion && !isIdentifier(name)) {
            item.insertText = `call ${valueToTCString(name)}`;
        }
        if (def.action && def.action.name != "dynamic") {
            documentation = getActionDocumentation(def.action, configuration.dfRank);
            if (!AD.rankCheck(configuration.dfRank, def.action.requiresRank)) {
                if (!item.tags) item.tags = [];
                item.sortText = "\uFFFF" + item.label;
                item.tags.push(CompletionItemTag.Deprecated);
            }
        } else {
            //creating a parameter object so that it can work with the existing string gen is kinda a hack but whatever
            let returnTypeString: string = ""
            if (def.defaultReturnType != null) {
                let returnP = new AD.Parameter([
                    [new AD.ParameterGroupValue(
                        tcTypeToDF[def.defaultReturnType.name],
                        // TODO: description for return types
                    )]
                ])

                returnTypeString = getDFParamString([returnP],"\n\n**Returns Value:**\n\n","")
            }

            let paramString: string;
            let convertedParams: AD.Parameter[] = [];
            // TODO: handle multiple signatures maybe?
            for (const param of def.signatures[0].params) {
                convertedParams.push(new AD.Parameter([
                    [new AD.ParameterGroupValue(
                        tcTypeToDF[param.type.name],
                        param.name,
                        param.optional,
                        param.plural,
                        param.description != undefined ? param.description.split("\n") : undefined
                    )]
                ]))
            }

            paramString = getDFParamString(convertedParams, "\n\n**Parameters:**\n\n", "\n\n**No Parameters**");
            documentation = `${paramString}${returnTypeString}`;

            if (def.description) documentation = def.description + "\n" + documentation;
        }
    }
    else if (def instanceof ValueDefinition) {
        item = {
            label: name,
            kind: CompletionItemKind.Field,
            commitCharacters: [";"],
        }
        if (def.gameValue) {
            documentation = getValueDocumentation(def.gameValue);
        }
    }
    else if (def instanceof PropertyDefinition) {
        item = {
            label: name,
            kind: CompletionItemKind.Field,
            sortText: name,
        };
        if (def.autocompleteSortPrefix) item.sortText = def.autocompleteSortPrefix + name;
        documentation = `\`\`\`tc\n${name}: ${def.type.toString()}\n\`\`\` \nThis property can be accessed and assigned to.`;
    }
    else if (def instanceof NamespaceDefinition) {
        item = {
            label: name,
            kind: def.flags.isType ? CompletionItemKind.Class : CompletionItemKind.Module,
            commitCharacters: ["."]
        };
        if (def.flags.isType) {
            documentation = (TYPE_DESCRIPTIONS[name] ?? "") + `\n\nAccess this as a namespace (e.g. \`${name}.${Object.keys(def.members)[0]}\`) for related functions.`;
        } else if (def.nameFunction) {
            documentation = def.nameFunction.description ?? ""
        }

        // make sure documentation is displayed in a deterministicish order
        let comments = [...sortNodesByFileAndPos(def.astNode.flatMap(s=>s.attachedComments))];
        // all schema-borne documentation intentioanlly goes at the end
        let schema = def.getSchemaType();
        if (schema?.matches(Type.namespace)) {
            let schemaNodes = (schema?.data as NamespaceTypeData).namespace.astNode;
            // not in the mood to make this code good, sowwy :<
            comments.push(...sortNodesByFileAndPos(schemaNodes.flatMap(
                s => s.parent?.parent instanceof SchemaStatement
                    ? s.parent.parent.attachedComments
                    : []
            )));
        }

        let userDocs = commentsToDocumentation(comments, true);
        if (userDocs !== undefined) {
            documentation = userDocs + "\n\n" + documentation;
        }
    }
    else if (def instanceof NamespaceVariableDefinition) {
        item = {
            label: name,
            kind: CompletionItemKind.Field,
            sortText: name,
        }
        let pathString = "";
        documentation = `\`\`\`tc\n${name}: ${def.type.toString()}\n\`\`\`${pathString}`;
        if (def.description) documentation = def.description + "\n\n" + documentation;
    }
    else {
        item = {label: "❌INTERNAL ERROR!❌"};
        documentation = `Could not generate completion item for definition of type ${def.constructor.name}`
    }
    // if (def.parent instanceof NamespaceDefinition && !def.parent.isGlobalNamespace() && !def.parent.flags.isVirtual) {
    //     documentation += `\n\`\`\`tc\n/* Full path:\n${def.parent.getStringifiedPath()}.${name}\n\`\`\``
    // }
    item.documentation = {
        kind: "markdown",
        value: documentation
    }
    return item;
}

function generateTypeMemberCompletions(type: Type): CompletionItem[] {    
    let members = type.getMembers();
    if (members == null) return [];

    let items: CompletionItem[] = [];
    for (const m of members) {
        let mType = type.getMemberType(m);
        if (mType.matches(Type.function)) {
            items.push(generateDefinitionCompletion(m, (mType.data as FuncTypeData).definition));
        } else {
            let name = isIdentifier(m) ? m : valueToTCString(m);
            let description: string | undefined;
            if (type.matches(Type.dict)) {
                description = (type.data as DictTypeData).keyDescriptions[m];
            }
            items.push({
                label: m, 
                documentation: {
                    kind: "markdown",
                    value: `\`\`\`tc\n${name}: ${mType.toString()}\n\`\`\`\n${description ? "\n\n"+description : ""}`
                },
                kind: CompletionItemKind.Field
            });
        }
    }
    return items;
}

function generateTypePropertyCompletions(type: Type, typeProcessor: TypeProcessor): CompletionItem[] {
    let properties = type.getProperties(typeProcessor);
    if (properties == null) return [];


    let items: CompletionItem[] = [];
    for (const p of properties) {
        let def = type.getPropertyDefinition(p, typeProcessor);
        if (!def) continue;
        if (
            configuration.rankBehavior == "hideInaccessible" 
            && def instanceof FunctionDefinition
            && def.action
            && !AD.rankCheck(configuration.dfRank, def.action.requiresRank)
        ) continue;
        items.push(generateDefinitionCompletion(p, def));
    }

    return items;
}

function generateVariableCompletions(envFrame: EnvironmentFrame, atPos: number, options: {explicitScope?: VariableScope, replaceString?: Token, doc?: TrackedDocument, excludeName?: string} = {}): CompletionItem[] {
    if (options.replaceString != undefined && options.doc == undefined) throw new Error("options.doc must be provided if options.replaceString is present");
    let items: CompletionItem[] = [];
    // collect variable data
    let seenVars: Map<string, Map<VariableScope, VariableEntry>> = new Map();
    let varFrame: EnvironmentFrame | null = envFrame;

    while (varFrame != null) {
        for (const scopeLayer of varFrame.variables.values()) {
            for (const [scope, varLayer] of scopeLayer.entries()) {
                if (options.explicitScope !== undefined && scope != options.explicitScope) continue;
                for (const variable of varLayer) {
                    if (options.excludeName !== undefined && variable.id.name == options.excludeName) continue;
                    if (variable.effectiveBeyondPosition >= atPos) continue;
                    let entries = seenVars.getOrInsert(variable.id.name, new Map());
                    if (entries.has(variable.id.scope) && entries.get(variable.id.scope)!.effectiveBeyondPosition > variable.effectiveBeyondPosition) continue;
                    entries.set(variable.id.scope, variable);
                }
            }
        }
        varFrame = varFrame.parent;
    }

    // turn variable data into items
    for (const [name, scopeLayer] of seenVars.entries()) {
        for (const [scope, entry] of scopeLayer.entries()) {
            let type = entry.type ?? Type.unknown;
            let scopeStr = VariableScope[scope].toLowerCase();
            let stringifiedName = name;
            if (!isIdentifier(stringifiedName) || options.replaceString) {
                stringifiedName = valueToTCString(name, options.replaceString?.getStringExtraData().quoteChar ?? '"');
            }
            let multipleVars = (scopeLayer.size > 1 && scope != Math.max(...scopeLayer.keys()));
            
            let rawDescription: string | undefined;
            if (entry.description !== undefined) {
                rawDescription = entry.description;
            } else {
                // if there is a higher up definition that does have a description, use that
                let betterEntry = envFrame.getVariableEntry(entry.id, atPos, {requireDescription: true});
                if (betterEntry) rawDescription = betterEntry.description;
            }

            let description = rawDescription ? "\n"+rawDescription : ""
            let documentation: MarkupContent = {
                kind: 'markdown', 
                value: `\`\`\`tc\n${scopeStr} ${stringifiedName}: ${type}\n\`\`\`${description}`
            };

            if (!multipleVars && stringifiedName == name) {
                items.push({
                    label: name,
                    documentation: documentation,
                    kind: CompletionItemKind.Variable,
                });
            } else if (options.replaceString && options.doc) {
                items.push({
                    label: name,
                    documentation: documentation,
                    kind: CompletionItemKind.Variable,
                    textEdit: {
                        range: {
                            start: options.doc.indexToLinePosition(options.replaceString.startPos), 
                            end: options.doc.indexToLinePosition(options.replaceString.endPos),
                            // start: param.position,
                            // end: param.position,
                        },
                        newText: stringifiedName,
                    },
                    filterText: stringifiedName,
                })
            } else {
                items.push({
                    label: multipleVars ? `${name} (${scopeStr})` : name,
                    documentation: documentation,
                    insertText: `${options.explicitScope ? '' : scopeStr+" "}${stringifiedName}`,
                    filterText: name,
                    kind: CompletionItemKind.Variable,
                });
            }
        }
    }
    return items;
}

const typeNameCompletions: CompletionItem[] = Object.entries(Type).map(([k, v]) => {
    if (!(v instanceof Type || v.constructsType)) return null;
    if (!Type.assignableTypes.has(k)) return null;
    return k
}).filter(v => v != null).map(n => ({
    label: n,
    kind: CompletionItemKind.TypeParameter
}))

const keywordCompletions: CompletionItem[] = KEYWORDS.map(kw => ({
    label: kw,
    kind: CompletionItemKind.Keyword
}));

const namespaceBodyKeywordCompletions: CompletionItem[] = ["namespace","schema","var","function","process"].map(kw => ({
    label: kw,
    kind: CompletionItemKind.Keyword,
    sortText: "\uFFFF"+kw
}));

const particleFieldCompletions: {[field: string]: CompletionItem} = Object.fromEntries(
    Object.keys(PARTICLE_FIELD_DEFAULTS).map(
        (field): [string, CompletionItem] => [field, {
            label: field,
            kind: CompletionItemKind.Enum,
            sortText: "\u0000"+field,
        }]
    )
);

const createSelectionCompletions: CompletionItem[] = Object.entries(SELECT_ACTIONS).map(
    ([name, def]) => generateDefinitionCompletion(name, def)
);
const filterSelectionCompletions: CompletionItem[] = Object.entries(FILTER_ACTIONS).map(
    ([name, def]) => generateDefinitionCompletion(name, def)
);

function getNearestCallNode(node: ASTNode, typeProcessor: TypeProcessor, envFrame: EnvironmentFrame, index: number): [callNode: CallExpression | CallOrStartExpression, definition: FunctionDefinition] | [null, null] {
    // find the function call this node is a part of, if there is one
    let callNode: ASTNode = node;
    let listFound = false;
    while (callNode.parent != null) {
        if (callNode instanceof ListExpression) listFound = true;
        // checking index < n.endPos is required otherwise placing the caret after
        // the argument list's closer would be counted as inside the list
        if (
            listFound 
            && (callNode instanceof CallExpression || callNode instanceof CallOrStartExpression) 
            && index < callNode.endPos
        ) {
            break;
        }
        callNode = callNode.parent;
    }
    
    
    if (callNode instanceof CallOrStartExpression) {
        let isProcess = callNode.keyword.type == TokenType.START;
        // TODO(namespaces): update this so it can properly resolves expressions AND global funcs
        return [null, null];

        // let definition = typeProcessor.getUserFuncDef(isProcess, callNode.callee.value, true);
        // return definition ? [callNode, definition] : [null, null];
    } else if (callNode instanceof CallExpression) {
        let closestForLoop = callNode.getClosestAncestor(ForStatement);
        let calleeType = typeProcessor.evaluateExpression(callNode.callee, envFrame);
        let definition: FunctionDefinition | null = null;

        // special for loop actions
        if (
            closestForLoop 
            && closestForLoop?.iteratorExpression 
            && (callNode == closestForLoop.iteratorExpression || callNode.isChildOf(closestForLoop.iteratorExpression))
            && isForLoopActionCall(callNode)
        ) {
            definition = REPEAT_ACTIONS[callNode.callee.token.value]!.def;
        } 
        // normal functions
        else if (calleeType.matches(Type.function)) {
            definition = (calleeType.data as FuncTypeData).definition
        } else if (calleeType.matches(Type.namespace)) {
            definition = (calleeType.data as NamespaceTypeData).namespace.nameFunction ?? null;
        }
        if (!definition) return [null, null];
        return [callNode, definition];
    } else {
        return [null, null]
    }
}

/**
 * Returns the type and definition associated with a given ASTNode
 * This is the function that powers the lookups involved in gotodef, hover, etc.
 */
function getNodeDefInfo(node: ASTNode, typeProcessor: TypeProcessor): [def: Definition | VariableEntry, type: Type] | [null, null] {
    let type: Type | null = null;
    let def: VariableEntry | Definition | null = null;
    let getVarEntryOf: VariableId | undefined;

    // type-based highlighting stuff
    if (node instanceof Token && node.type == TokenType.IDENTIFIER && node.parent instanceof AtomicExpression) {
        def = typeProcessor.resolveIdentifier(node);
        type = typeProcessor.evaluateExpression(node.parent);
        // if this declaration doesn't have an ast node, find one that does
        if (isVariableEntry(def) && !def.astNode) getVarEntryOf = def.id;
    }
    else if (node instanceof Token && node.type == TokenType.IDENTIFIER && node.parent instanceof AccessExpression) {
        let accesseeType = typeProcessor.evaluateExpression(node.parent.accessee);
        type = accesseeType.getPropertyType(node.value,typeProcessor);
        def = accesseeType.getPropertyDefinition(node.value, typeProcessor);
    }
    else if (node instanceof Token && node.parent instanceof VariableExpression && node.keyInParent == 'name') {
        getVarEntryOf = node.parent.getVarId();
    }
    else if (node instanceof Token && node.parent instanceof CallOrStartExpression && node.keyInParent == "callee") {
        let type = node.parent.keyword.type == TokenType.CALL ? "functions" : "processes"
        // TODO(namespaces): update this
        def = typeProcessor.globalFrame.namespace![type][node.value]?.[0] ?? null;
    }
    else if (node instanceof Token && node.type == TokenType.IDENTIFIER && node.parent instanceof NamespacePathExpression) {
        let segments = node.parent.segments().toArray();

        // take into account that u might be inside of a namespace statement and therefore
        // need to process relative to that namespace's location
        let currentDef: Definition | undefined = typeProcessor.globalNamespace;
        if (node.parent.parent instanceof NamespaceStatement) {
            let frame = typeProcessor.getNodeFrame(node.parent.parent.chunk);
            if (frame.namespace) {
                currentDef = frame.namespace;
                for (let i = 0; i < segments.length; i++) {
                    if (!currentDef.parent) break;
                    currentDef = currentDef.parent;
                }
            };
        }

        for (let i = 0; i < segments.length; i++) {
            if (currentDef instanceof NamespaceDefinition) 
                currentDef = currentDef?.getMember(segments[i].value);
            else 
                currentDef = undefined;

            if (!currentDef) break;

            if (currentDef.parent instanceof NamespaceDefinition) {
                type = getNamespaceMemberType(currentDef.parent,segments[i].value);
                def = currentDef;
                if (segments[i] == node) break;
            }
        }
    }
    if (getVarEntryOf) {
        def = typeProcessor.getNodeFrame(node).getVariableEntry(getVarEntryOf, node.startPos, {requireASTNode: true});
        if (def) type = def.type
    }
    if (!def || !type) return [null, null];
    return [def, type];
}

enum TokenHighlight {
    FUNCTION,
    KEYWORD,
    INTERFACE,
    NAMESPACE,
    PROPERTY,
    VARIABLE,
    CLASS,
    PARAMETER,
}

export class LanguageServer {
    connection: rpc.MessageConnection;
    workspaces: Map<URI, WorkspaceManager> = new Map();
    configuration: ServerTCConfiguration;

    constructor() {
        //==========[ setup ]=========\\

        let conn = rpc.createMessageConnection(
            new rpc.StreamMessageReader(process.stdin),
            new rpc.StreamMessageWriter(process.stdout)
        );
        this.connection = conn;
        conn.listen()
        
        setSlogCallback(this.log);
        setSnotifCallback(this.showText);
        this.configuration = configuration;
        
        //==========[ request handling ]=========\\

        conn.onRequest("initialize", (param: InitializeParams) => {
            let response: InitializeResult = {
                capabilities: {
                    textDocumentSync: TextDocumentSyncKind.Full,
                    //workspace folders
                    workspace: {
                        workspaceFolders: {
                            supported: true,
                            changeNotifications: false
                        }
                    },
                    hoverProvider: true,
                    definitionProvider: true,
                    //completion
                    completionProvider: {
                        resolveProvider: true,
                        triggerCharacters: [".","?",'"',"'"],
                        completionItem: {
                            labelDetailsSupport: true
                        }
                    },
                    //function signature
                    signatureHelpProvider: {
                        triggerCharacters: [",","("],
                    },
                    semanticTokensProvider: {
                        legend: {
                            tokenTypes: Object.keys(TokenHighlight)
                                .filter(key => Number.isNaN(Number(key)))
                                .map(key => key.toLowerCase()),
                            tokenModifiers: [],
                        },
                        full: true,
                    },
                }
            }

            if (param.workspaceFolders != null) {
                for (const w of param.workspaceFolders) {
                    this.workspaces.set(w.uri, new WorkspaceManager(w.uri, this))
                }
            }

            return response
        })

        // too lazy to make it incremental
        // if this somehow becomes a bigger bottleneck than type analysis u can complain to me
        conn.onRequest("textDocument/semanticTokens/full", (param: SemanticTokensParams) => {
            if (!param.textDocument.uri.endsWith(".tc")) return {data: []};
            let doc = this.getScriptFromUri(param.textDocument.uri);
            if (!doc) return {data: []};

            let typeProcessor = doc.workspace.typeProcessor;
            
            // note: atm there cannot be overlapping ranges and tokens cannot span more than one line.
            // they can be added out of order tho; they get sorted at the end
            const tokens: {startPos: number, endPos: number, tokenType: number}[] = [];

            function highlightNode(node: ASTNode, tokenType: TokenHighlight) {
                tokens.push({startPos: node.startPos, endPos: node.endPos, tokenType});
            }

            // highlight tokens
            function recurse(node: ASTNode | ASTNode[]) {
                if (Array.isArray(node)) {
                    for (let n of node) recurse(n);
                    return;
                }

                // vars for type based highlighting
                let typeHighlightNode: Token | null = null;
                let forceTypeHighlight = false;

                if (node instanceof NamespaceVariableStatement) {
                    highlightNode(node.keyword, TokenHighlight.KEYWORD);
                }
                else if (node instanceof CallOrStartExpression) {
                    if (
                        node.callee instanceof AtomicExpression 
                        && (
                            node.callee.token.type == TokenType.IDENTIFIER 
                            || node.callee.token.type == TokenType.STRING_LITERAL
                        )
                    ) {
                        highlightNode(node.callee.token, TokenHighlight.FUNCTION);
                    }
                }
                else if (node instanceof NamespaceStatement && node.path instanceof NamespacePathExpression) {
                    for (const segment of node.path.segments()) {
                        highlightNode(segment,TokenHighlight.NAMESPACE);
                    }
                }
                else if (node instanceof FunctionStatement) {
                    highlightNode(node.name, TokenHighlight.FUNCTION)
                }
                else if (node instanceof EventStatement) {
                    highlightNode(node.eventName, TokenHighlight.FUNCTION)
                }
                else if (node instanceof FunctionTypeExpression) {
                    highlightNode(node.keyword, TokenHighlight.CLASS)
                }
                else if (node instanceof ParameterExpression) {
                    highlightNode(node.name, TokenHighlight.PARAMETER);
                }
                // action tag names
                else if (
                    node instanceof BinaryExpression 
                    && node.left instanceof AtomicExpression && node.operator.type == TokenType.EQUALS
                    && node.parent instanceof ListExpression && node.parent.parent instanceof CallExpression
                ) {
                    highlightNode(node.left,TokenHighlight.PARAMETER);
                }

                // type-based highlighting stuff
                if (node instanceof AtomicExpression && node.token.type == TokenType.IDENTIFIER) {
                    typeHighlightNode = node.token;
                } else if (node instanceof AccessExpression) {
                    typeHighlightNode = node.propertyName;
                } else if (node instanceof Token && node.parent instanceof NamespacePathExpression) {
                    typeHighlightNode = node;
                }
                
                if (typeHighlightNode) {
                    let [typeHighlightDef, typeHighlightType] = getNodeDefInfo(typeHighlightNode, doc?.workspace.typeProcessor!);
                    if (typeHighlightType && typeHighlightDef) {
                        if (typeHighlightType.matches(Type.function) && (forceTypeHighlight || !(typeHighlightType.data as FuncTypeData).definition.flags.dontSemanticHighlight)) {
                            highlightNode(typeHighlightNode, TokenHighlight.FUNCTION);
                        } else if (isVariableEntry(typeHighlightDef) && typeHighlightDef.astNode instanceof ParameterExpression) {
                            highlightNode(typeHighlightNode, TokenHighlight.PARAMETER);
                        } else if (typeHighlightType.matches(Type.namespace) && !(typeHighlightType.data as NamespaceTypeData).namespace.flags.isClosed) {
                            highlightNode(typeHighlightNode, TokenHighlight.NAMESPACE)
                        } else if (isVariableEntry(typeHighlightDef)) {
                            highlightNode(typeHighlightNode, TokenHighlight.VARIABLE);
                        } else if (typeHighlightDef.isPropertyDefinition()) {
                            highlightNode(typeHighlightNode, TokenHighlight.PROPERTY);
                        } else if (typeHighlightDef.isNamespaceVariableDefinition() && !(node instanceof AtomicExpression)) {
                            highlightNode(typeHighlightNode, TokenHighlight.PROPERTY);
                        }
                    }
                }


                for (let c of node.children) recurse(c);
            }
            recurse(doc.compiler.ast);

            // slog("TOKENS: ",tokens.length);


            // pack them into the evil data array
            tokens.sort((a, b) => a.startPos - b.startPos);
            let data: number[] = [];
            let previousLine = 0;
            let previousCharacter = 0;
            for (const token of tokens) {
                const position = doc.indexToLinePosition(token.startPos);
                const deltaLine = position.line - previousLine;
                data.push(
                    deltaLine,
                    deltaLine == 0 ? position.character - previousCharacter : position.character,
                    token.endPos - token.startPos,
                    token.tokenType,
                    0,
                );
                previousLine = position.line;
                previousCharacter = position.character;
            }


            return {data};
        })

        conn.onRequest("textDocument/definition",(param: DefinitionParams) => {
            if (!param.textDocument.uri.endsWith(".tc")) return
            let doc = this.getScriptFromUri(param.textDocument.uri);
            if (doc == undefined) return;
            let index = doc?.linePositionToIndex(param.position);
            if (index == undefined) return;
            let node = doc.getAstNodeAtIndex(index);
            if (node == null) return; // todo: this is bad

            let [resolved] = getNodeDefInfo(node, doc.workspace.typeProcessor);
            if (!resolved) return;

            const nodeToLocation = (astNode: ASTNode) => {
                let declarationDoc = this.getScriptFromUri(astNode.getRoot().filePath)
                if (!declarationDoc) return null;
                return {
                    uri: declarationDoc.uri,
                    range: {
                        start: declarationDoc.indexToLinePosition(astNode.startPos),
                        end: declarationDoc.indexToLinePosition(astNode.endPos),
                    }
                }
            }

            if (resolved instanceof NamespaceDefinition) {
                // if theres a place this is defined with a schema just return that one
                // since its probably the most relevant/most canonical declaration
                let statementWithSchema: NamespaceStatement | undefined;
                let typeWithSchema: NamespaceTypeExpression | undefined; // omg that alignment is so satisfying
                for (const schemaStatement of resolved.schemaStatements) {
                    if (schemaStatement.parent?.parent instanceof NamespaceStatement) {
                        statementWithSchema = schemaStatement.parent.parent;
                    } else if (schemaStatement.parent?.parent instanceof NamespaceTypeExpression) {
                        typeWithSchema = schemaStatement.parent.parent;
                    }
                }
                if (statementWithSchema) return nodeToLocation(statementWithSchema);
                if (typeWithSchema) return nodeToLocation(typeWithSchema);

                // TODO(namespaces): if this namespace is only defined by its descendants, return statements of descendants
                return resolved.astNode.map(n => nodeToLocation(n));
            } 
            else if ((isVariableEntry(resolved) || resolved.isUserDefinable()) && resolved.astNode instanceof ASTNode) {
                return nodeToLocation(resolved.astNode);
            }
            return null;
        })

        conn.onRequest("textDocument/hover", (param: HoverParams) => {
            if (!param.textDocument.uri.endsWith(".tc")) return
            let doc = this.getScriptFromUri(param.textDocument.uri);
            if (doc == undefined) return;
            let index = doc?.linePositionToIndex(param.position);
            if (index == undefined) return;
            let node = doc.getAstNodeAtIndex(index);
            if (node == null) return; // todo: this is bad
            let envFrameNode = node;

            // TODO: abstract documentation generation into its own function
            // and just hook into that

            // show variable type on hover
            if (node instanceof Token && node.type == TokenType.IDENTIFIER) {
                let queryVarId: string | VariableId = node.value;
                let queryPosition = node.endPos;
                if (node.parent instanceof VariableExpression) {
                    // if the scope is specified here, use that when looking up the var
                    queryVarId = node.parent.getVarId();

                    let closestGroup = node.getClosestAncestor(GroupExpression);
                    let closestList = node.getClosestAncestor(ListExpression);

                    // if this variable is being assigned to something (type or value), query after the assignment has been completed
                    if (node.parent.parent instanceof AssignmentStatement || node.parent.parent instanceof ExpressionStatement){ 
                        queryPosition = node.parent.parent.endPos+1;
                    }
                    // repeat (var to ...)
                    else if (closestGroup && closestGroup.keyInParent == "countExpression" && closestGroup.parent instanceof RepeatStatement && closestGroup.parent.chunk) {
                        envFrameNode = closestGroup.parent.chunk
                        queryPosition = closestGroup.parent.chunk.startPos+1;
                    }
                    // for (var of ...)
                    else if (closestList && closestList.keyInParent == "variableList" && closestList.parent instanceof ForStatement && closestList.parent.chunk) {
                        envFrameNode = closestList.parent.chunk;
                        queryPosition = closestList.parent.chunk.startPos+1;
                    }
                }

                let envFrame = doc.workspace.typeProcessor.getNodeFrame(envFrameNode);
                let varEntry = envFrame.getVariableEntry(queryVarId, queryPosition);
                
                if (!varEntry) return;

                let name = node.value;
                let scopeStr = VariableScope[varEntry.id.scope].toLowerCase();
                let stringifiedName = name;
                if (!isIdentifier(stringifiedName)) {
                    stringifiedName = valueToTCString(name, '"');
                }
                let documentation: MarkupContent = {
                    kind: 'markdown', 
                    value: `\`\`\`tc\n${scopeStr} ${stringifiedName}: ${varEntry.type ?? "any"}\n\`\`\``
                };
                return {contents: documentation, range: {
                    start: doc.indexToLinePosition(node.startPos),
                    end: doc.indexToLinePosition(node.endPos),
                }} as Hover
            }
        })


        // TODO: handle empties
        conn.onRequest("textDocument/signatureHelp",(param: SignatureHelpParams) => {
            if (!param.textDocument.uri.endsWith(".tc")) return
            let doc = this.getScriptFromUri(param.textDocument.uri);
            if (doc == undefined) return;
            let index = doc?.linePositionToIndex(param.position);
            if (index == undefined) return
            let node = doc.getAstNodeAtIndex(index);
            if (node == null) return; // todo: this is bad
            let envFrame = doc.workspace.typeProcessor.getNodeFrame(node);

            let [callNode, definition] = getNearestCallNode(node, doc.workspace.typeProcessor, envFrame, index);
            slog(`${callNode}, ${definition}`);
            if (callNode == null || definition == null) return;


            let [calleeValue, calleeCode] = doc.compiler.compileExpression(callNode.callee, {});

            let args = callNode.args.elements;
            let argTypes = args.map(a => doc.workspace.typeProcessor.evaluateExpression(a, envFrame));
            if (callNode.args.hasTrailingDelimiter) argTypes.push(Type.any);

            let activeArgIndex = 0;
            for (let i = 0; i < args.length; i++) {
                let argUpperBound = (
                    (i == args.length-1 && !callNode.args.hasTrailingDelimiter)
                    ? callNode.args.closer.startPos+1
                    : callNode.args.elementStartPositions[i+1]
                );
                if (index < argUpperBound) break;
                activeArgIndex++;
            }

            // build the signature infos
            let signatureInfos: SignatureInformation[] = []
            let bestFitIndex = 0;
            let bestFitStrength = 0;

            // handle signatures that are modified by method calls
            let signaturesToUse = definition.signatures;
            if (calleeValue instanceof FunctionValue && calleeValue.methodCallOf != undefined) 
                signaturesToUse = methodizeParameterSignatures(definition.signatures, calleeValue.methodCallOf.getType(doc.workspace.typeProcessor));

            for (let sigIndex = 0; sigIndex < signaturesToUse.length; sigIndex++) {
                const signature = signaturesToUse[sigIndex];
                let info = {
                    parameters: [],
                    label: ""
                } as SignatureInformation

                if (definition.deprecationMessage !== undefined) {
                    info.documentation = {
                        kind: "markdown",
                        value: `⚠️ **THIS IS DEPRECATED** ⚠️\n\n----\n\n${definition.deprecationMessage}\n\n----\n\n`
                    };
                }

                let paramStrings: string[] = []

                for (const param of signature.params) {
                    let paramString: string
                    paramString = `${param.plural ? "..." : ""}${param.name}${param.optional ? "*" : ""}: ${param.type.name}`
                    info.parameters!.push({label: paramString, documentation: param.description ? {kind: "markdown", value: param.description} : undefined})
                    paramStrings.push(paramString)
                }

                let tagAmount = Object.values(definition.action?.tags ?? {}).length;
                let tagString = tagAmount > 0 ? ` + ${tagAmount} tag${tagAmount > 1 ? "s" : ""}` : "";
                let name = isIdentifier(definition.name) ? definition.name : valueToTCString(definition.name,'"');
                info.label = `${name}(${paramStrings.join(", ")})${tagString}`
                
                info.parameters?.push({label: tagString});

                let argsToParams = matchArgsToParams(args,argTypes, signature);
                info.activeParameter = argsToParams[activeArgIndex] ?? argTypes.length;

                // highlight tags string if this arg is a tag
                if (info.activeParameter == -1) {
                    info.activeParameter = info.parameters!.length-1;
                }
                // always highlight the last parameter if it's something plural (e.g. the texts in SendMessage)
                else if (signature.params.length > 0 && info.activeParameter >= signature.params.length && signature.params[signature.params.length-1].plural) {
                    info.activeParameter = signature.params.length-1;
                }
                // if the argument is beyond the parameter list, by default it will land at the extra param for tags
                // therefore it needs to be bumped up one to display properly
                else if (info.activeParameter == signature.params.length) {
                    info.activeParameter++;
                }

                // score how many arguments are correct to figure out which signature should be shown
                let strength = 0;
                for (let argIndex = 0; argIndex < argsToParams.length; argIndex++) {
                    let paramIndex = argsToParams[argIndex];
                    if (paramIndex == -1) continue;
                    if (argTypes[argIndex].matches(signature.params[paramIndex].type)) {
                        // prioritize filling required parameters over later on optional parameters of the same type
                        if (signature.params[paramIndex].optional) {
                            strength += 1;
                        } else {
                            strength += 2;
                        }
                    }
                }
                if (strength > bestFitStrength) {
                    bestFitIndex = sigIndex;
                    bestFitStrength = strength;
                }

                signatureInfos.push(info)
            }

            return {
                signatures: signatureInfos,
                activeSignature: bestFitIndex,
            } as SignatureHelp;
        }) 

        conn.onRequest("completionItem/resolve", (item: CompletionItem) => {
            let data = item.data as CompletionItemData;
            if (!data) { return item; }

            let documentation = "";
            if (data.type == CompletionItemType.TAG_NAME) {
                let options = Object.entries(data.tag.options).map(([name, data]) => `\`${name}\`${data.description.length > 0 ? " - "+data.description.replaceAll("<","\\<") : ""}`).join("\n\n")
                documentation = `${data.tag.name}\n\n**Options:** \n\n${options}\n\n**Default option:** \`${data.tag.defaultOption}\``;
            }
            else if (data.type == CompletionItemType.TAG_OPTION) {
                documentation = data.tag.options?.[data.option].description.replaceAll("<","\\<");
            }
            else {
                return item;
            }
            item.documentation = {
                kind: "markdown",
                value: documentation
            };
            return item;
        })

        conn.onRequest("textDocument/completion", async (param: CompletionParams) => {
            if (!param.textDocument.uri.endsWith(".tc")) return
            let doc = this.getScriptFromUri(param.textDocument.uri);
            if (doc == undefined) return;
            let index = doc?.linePositionToIndex(param.position);
            if (index == undefined) return

            let items: CompletionItem[] = [];

            let node = doc.getAstNodeAtIndex(index);
            if (node == null) return; // todo: this is bad
            let envFrame = doc.workspace.typeProcessor.getNodeFrame(node);

            slog("\nNode trace:");
            slog(visualizeNodeAncestors(node));

            let includeGenerics = true;

            //=--------------------------=\\
            //=- context specific stuff -=\\
            //=--------------------------=\\

            let [callNode, definition] = getNearestCallNode(node, doc.workspace.typeProcessor, envFrame, index);
            if (node.parent instanceof AccessExpression && (node.keyInParent == "accessorToken" || node.keyInParent == "propertyName")) {
                let accessExpression = node.parent as AccessExpression;
                let accesseeType = doc.workspace.typeProcessor.evaluateExpression(accessExpression.accessee, envFrame);
                items = generateTypePropertyCompletions(accesseeType, doc.workspace.typeProcessor);

                // also include field items that just turn into the proper bracketed access expressions
                if (accesseeType.matches(Type.dict)) {
                    items.push(...generateTypeMemberCompletions(accesseeType).map(item => {
                        item.textEdit = {
                            range: {
                                start: doc.indexToLinePosition(accessExpression.accessorToken.startPos),
                                end: doc.indexToLinePosition(node.endPos),
                            },
                            newText: `[${valueToTCString(item.label)}]`
                        }
                        item.filterText = "." + item.label;
                        item.commitCharacters = [".","["," "];
                        return item;
                    }))
                }

                includeGenerics = false;
            }
            else if (node.parent instanceof BracketedAccessExpression || (node.parent instanceof AtomicExpression && node.parent.parent instanceof BracketedAccessExpression)) {
                let accessExpression = (node.parent instanceof BracketedAccessExpression ? node.parent : node.parent.parent) as BracketedAccessExpression;
                let accesseeType = doc.workspace.typeProcessor.evaluateExpression(accessExpression.accessee, envFrame);
                items = generateTypeMemberCompletions(accesseeType).map(
                    item => {
                        item = stringizeCompletionItem(item, node, doc)
                        item.sortText = "\u0000"+item.label;
                        return item;
                    }
                );
            }
            // event names
            else if (
                (node instanceof EventStatement && index > node.type.endPos && index < node.chunk.startPos)
                || (node.parent instanceof EventStatement && node.keyInParent == "eventName")
            ) {
                let s = node instanceof EventStatement ? node : node.parent as EventStatement;
                let headerType: HeaderType = DFCodeblockName[TokenType[s.type.type]];

                for (const [tcEvent, dfEvent] of Object.entries(tcEventToDf.get(headerType) ?? {})) {
                    let eventAction = AD.actions.get(headerType)![dfEvent];
                    let item: CompletionItem = {
                        label: tcEvent,
                        kind: CompletionItemKind.Event,
                        documentation: {
                            kind: "markdown",
                            value: getEventDocumentation(eventAction, configuration.dfRank)
                        }
                    };
                    if (!AD.rankCheck(configuration.dfRank, eventAction.requiresRank)) {
                        if (configuration.rankBehavior == "crossOutInaccessible") {
                            item.tags = [CompletionItemTag.Deprecated];
                            item.sortText = "\uFFFF" + item.label;
                        } else {
                            continue;
                        }
                    }
                    items.push(item);
                }

                includeGenerics = false;
            }
            // import/namespace statement path
            else if (
                (node.keyInParent == "path" && (node.parent instanceof ImportStatement || node instanceof NamespaceStatement))
                || ((node instanceof ImportStatement || node instanceof NamespaceStatement) && index >= node.keyword.endPos && index <= node.path.startPos)
                || (node instanceof Token && node.parent instanceof NamespacePathExpression && (node.parent.parent instanceof ImportStatement || node.parent.parent instanceof NamespaceStatement))
                || (node instanceof MissingExpression && node.parent instanceof NamespaceStatement && node.keyInParent == "path")
            ) {
                let statement = (
                    (node instanceof Token) ? node.parent?.parent
                    : (node instanceof NamespacePathExpression || node instanceof MissingExpression) ? node.parent
                    : node
                ) as ImportStatement | NamespaceStatement;

                let relevantNamespace: NamespaceDefinition | null = doc.workspace.typeProcessor.globalNamespace;
                // if this is a namespace statement, make sure to start at the right place
                if (statement instanceof NamespaceStatement) {
                    let frame = doc.workspace.typeProcessor.getNodeFrame(statement);
                    relevantNamespace = frame.getRelevantNamespace();
                }

                
                let token: Token | undefined;
                if (node instanceof Token) {
                    let pathNode = node.parent as NamespacePathExpression;
                    for (token of pathNode.tokens) {
                        if (node instanceof Token && node == token) break;
                        if (token.type == TokenType.DOT) continue;
                        let m = relevantNamespace!.getMember(token.value);
                        if (m && m instanceof NamespaceDefinition) {
                            relevantNamespace = m;
                        } else {
                            relevantNamespace = null;
                            break;
                        }
                    }
                }
                if (relevantNamespace != null) {
                    for (const [ident, def] of relevantNamespace.iterateMembers()) {
                        if (statement instanceof NamespaceStatement && (!def.isNamespaceDefinition() || statement instanceof NamespaceStatement && def.flags.isClosed)) continue;
                        // if this single case in the only thing declaring a certain namespace,
                        // hide this entry since it will only get in the way
                        if (
                            // TODO(namespaces): make this detection less janky
                            ident == token?.value 
                            && (
                                (statement instanceof NamespaceStatement && statement.chunk instanceof ChunkExpression && def.isNamespaceDefinition() && def.astNode.length == 1)
                                || (statement.path instanceof NamespacePathExpression && token != statement.path.tokens[statement.path.tokens.length-1])
                            )
                        ) {
                            continue;
                        }
                        
                        // only include namespaces in namespace statement
                        if (statement instanceof NamespaceStatement && !(def instanceof NamespaceDefinition)) {
                            continue;
                        }
                        let item = generateDefinitionCompletion(ident, def);
                        

                        if (ident in BUILTIN_NAMESPACE_DEFAULT_STATES) {
                            item.sortText = "z" + (item.sortText ?? item.label);
                        }
                        items.push(item);
                    }
                }
                includeGenerics = false;
            }
            // hide generics in import statement's alias identifier
            else if (
                (node instanceof ImportStatement && node.asKeyword && index >= node.asKeyword.endPos)
                || (node.keyInParent == "asIdentifier" && node.parent instanceof ImportStatement)
            ) {
                includeGenerics = false;
            }
            // variable names when a scope is provided
            else if (node instanceof VariableExpression || (node instanceof Token && node.parent instanceof VariableExpression && node.keyInParent == "name")) {
                let variableExpression = (node instanceof VariableExpression ? node : node.parent) as VariableExpression;
                includeGenerics = false;
                items.push(...generateVariableCompletions(envFrame, node.startPos, {
                    explicitScope: VariableScope[TokenType[variableExpression.scope.type]],
                    replaceString: node instanceof Token && node.type == TokenType.STRING_LITERAL ? node : undefined,
                    doc: doc,
                    excludeName: node instanceof Token ? node.value : undefined,
                }));
            }
            // special stuff in namespace bodies
            else if (
                (node instanceof ChunkExpression && (node.parent instanceof NamespaceStatement || node.parent instanceof NamespaceTypeExpression))
                || (node instanceof Token && node.parent instanceof ChunkExpression && (node.parent.parent instanceof NamespaceStatement || node.parent.parent instanceof NamespaceTypeExpression))
                // most beautiful condition ive ever written
                || (node instanceof Token && node.parent instanceof AtomicExpression && node.parent.parent instanceof ExpressionStatement && node.parent.parent.parent instanceof ChunkExpression && (node.parent.parent.parent.parent instanceof NamespaceStatement || node.parent.parent.parent.parent instanceof NamespaceTypeExpression))
            ) {
                includeGenerics = false;
                items.push(...namespaceBodyKeywordCompletions);
                let namespace = doc.workspace.typeProcessor.getNodeFrame(node).getRelevantNamespace();
                let schemaType = namespace.getSchemaType();
                if (schemaType?.matches(Type.namespace)) {
                    let schema = (schemaType.data as NamespaceTypeData).namespace;
                    for (const [key, def] of schema.iterateMembers()) {
                        // dont prompt creation of members that already exist and are explicitly defined
                        let existingMember = namespace.getMember(key);
                        if (
                            existingMember?.isUserDefinable()
                            && existingMember.astNode != undefined
                            && (Array.isArray(existingMember.astNode) ? existingMember.astNode : [existingMember.astNode])
                                .some(memberNode => namespace.astNode.some(namespaceNode => memberNode.isChildOf(namespaceNode)))
                        ) continue;

                        if (def.isNamespaceVariableDefinition()) {
                            items.push({
                                label: key,
                                kind: CompletionItemKind.Variable,
                                insertTextFormat: InsertTextFormat.Snippet,
                                insertText: `var ${key} = $1;$0`
                            })
                        } else if (def.isFunctionDefinition()) {
                            let keywordString = def.flags.isProcess ? "process" : "function";
                            let paramStrings: string[] = [];
                            for (const p of def.signatures[0].params) {
                                paramStrings.push(`${p.plural?'...':''}${p.name}${p.optional?'?':''}: ${p.type}`);
                            }
                            let returnTypeString = def.defaultReturnType.matches(Type.void) ? '' : `: ${def.defaultReturnType.toString()}`;
                            items.push({
                                label: key,
                                kind: CompletionItemKind.Function,
                                insertTextFormat: InsertTextFormat.Snippet,
                                insertText: `${keywordString} ${key}(${paramStrings.join(", ")})${returnTypeString} {\n\t$0\n}`,
                                insertTextMode: InsertTextMode.adjustIndentation
                            })
                        } else if (def.isNamespaceDefinition()) {
                            items.push({
                                label: key,
                                kind: CompletionItemKind.Module,
                                insertTextFormat: InsertTextFormat.Snippet,
                                insertText: `namespace ${key} {\n\t$0\n}`,
                                insertTextMode: InsertTextMode.adjustIndentation
                            })
                        }
                    }
                }
            }
            // types if ur inside a type expression
            else if (
                node instanceof TypeAssignmentExpression 
                || node instanceof MultiTypeAssignmentExpression
                || (node instanceof Token && node.type == TokenType.COLON && node.keyInParent == "colon")
                || (node instanceof Token && node.parent instanceof TypeExpression && node.keyInParent == "type")
                || (node.parent instanceof ListExpression && node.parent?.keyInParent == "subType")
                || (node.keyInParent == "keyword" && node.parent instanceof FunctionTypeExpression)
                || (node.keyInParent == "keyword" && node.parent instanceof NamespaceTypeExpression)
            ) {
                includeGenerics = false;
                items.push(...typeNameCompletions);
            }
            // function names in a call/start expression
            else if (node instanceof CallOrStartExpression || (node instanceof Token && node.parent instanceof CallOrStartExpression && node.keyInParent == "callee")) {
                includeGenerics = false;
                let callExpression = (node instanceof CallOrStartExpression ? node : node.parent) as CallOrStartExpression;
                let isProcess = callExpression.keyword.type == TokenType.START;
                items.push(...Object.values(doc.workspace.typeProcessor.globalFrame.namespace![isProcess ? "processes" : "functions"]).map(
                    v => {
                        let item = generateDefinitionCompletion(v[0].name, v[0]);
                        item = stringizeCompletionItem(item, node, doc, true);
                        return item;
                    }
                ))
            }
            // action names in a select/filter statement
            else if (
                (node instanceof SelectionExpression && node.keyword.endPos < index && index <= node.endPos) || 
                (node instanceof Token && node.parent instanceof SelectionExpression && (node.keyInParent == "name" || node.keyInParent == "nameInverterToken"))
            ) {
                includeGenerics = false;
                let callExpression = (node instanceof SelectionExpression ? node : node.parent) as SelectionExpression;
                let isFilter = callExpression.keyword.type == TokenType.FILTER;
                items = isFilter ? filterSelectionCompletions : createSelectionCompletions;
            }
            // hide generics when typing parameters in a function definition
            // or when typing a function's name
            else if (
                // parameters
                (node instanceof ListExpression && node.parent instanceof FunctionStatement && node.keyInParent == "params")
                || (node instanceof Token && node.parent instanceof ParameterExpression && node.keyInParent == "name")
                || (node instanceof Token && node.parent instanceof ListExpression && node.parent.parent instanceof FunctionStatement)
                // function name
                || (node instanceof Token && node.parent instanceof FunctionStatement && node.keyInParent == "name")
            ) {
                includeGenerics = false;
            }
            else if (includeGenerics && callNode && definition && node.getClosestAncestor(ListExpression) == callNode.args) {
                let closestBinary = node.getClosestAncestor(BinaryExpression);
                // action tags
                if (definition.action ?? definition.compile == COMPILE_START_PROCESS) {
                    let action = definition.action ?? AD.actions.get(DFCodeblockName.START_PROCESS)!.dynamic!;
                    let tagBinary: BinaryExpression & {left: AtomicExpression};
                    // tag value
                    if (
                        closestBinary
                        && (
                            (
                                binaryIsNamedArgument(closestBinary, callNode)
                                && (tagBinary = closestBinary)
                            )
                            || (
                                closestBinary.operator.type == TokenType.COALESCE
                                && closestBinary.parent instanceof BinaryExpression
                                && binaryIsNamedArgument(closestBinary.parent, callNode)
                                && (tagBinary = closestBinary.parent)
                            )
                        )
                        && (
                            node.isChildOf(closestBinary.right) 
                            || node == closestBinary.operator
                            || node == closestBinary && index >= closestBinary.operator.startPos
                        )
                    ) {
                        let tagName = tagBinary.left.token.value;
                        let tag = action.tcTagMap[tagName];
                        if (tag) {
                            for (const [optName, optData] of Object.entries(tag.options)) {
                                let item: CompletionItem = {
                                    label: optName,
                                    kind: CompletionItemKind.EnumMember,
                                    sortText: "\u0000"+optName,
                                    data: {
                                        type: CompletionItemType.TAG_OPTION,
                                        tag: tag,
                                        option: optName,
                                    } as CompletionItemData
                                };
                                stringizeCompletionItem(item, node, doc);
                                items.push(item);
                            }
                        }
                    }
                    // tag name
                    else if (includeGenerics && !(node instanceof Token && node.parent instanceof AtomicExpression && node.type != TokenType.IDENTIFIER)) {
                        const existingTags = getExistingNamedArgs(callNode.args);

                        for (const tag of Object.values(action.tags)) {
                            let tcName = AD.getTCTagName(tag.name);
                            if (existingTags.includes(tcName)) continue;

                            items.push({
                                label: tcName,
                                insertText: tcName,
                                kind: CompletionItemKind.Enum,
                                commitCharacters: ["="],
                                data: {
                                    type: CompletionItemType.TAG_NAME,
                                    tag: tag,
                                } as CompletionItemData,
                                sortText: "\u0000"+tcName
                            });
                        }
                    }
                }
                // note names in pitch param
                else if (posIndexIsInListElement(callNode.args, index, 1) && definition == SND_CONSTRUCTOR || definition == CSND_CONSTRUCTOR) {
                    let relevantArg = callNode.args.elements[1]?.getRealExpression();
                    // only show if you're in a string to avoid unnecessarily cluttering completion list
                    if (relevantArg instanceof AtomicExpression && relevantArg.token.type == TokenType.STRING_LITERAL) {
                        items.push(...MCNote.getAllNotes().map(note => stringizeCompletionItem({
                            label: note,
                            filterText: note,
                            kind: CompletionItemKind.Text,
                            sortText: ""+MCNote.getPitchFromNote(note)!
                        }, relevantArg.token, doc)));
                    }
                }
                // sound names and variants
                else if (definition == SND_CONSTRUCTOR) {
                    // names
                    if (posIndexIsInListElement(callNode.args, index, 0)) {
                        items.push(...Object.values(AD.sounds).map(sound => 
                            stringizeCompletionItem({
                                label: sound.id,
                                kind: CompletionItemKind.Text,
                                sortText: "\u0000"+sound.id,
                            }, node, doc)
                        ));
                    }
                    // variants
                    else if (posIndexIsInListElement(callNode.args, index, 3)) {
                        let [nameValue, _] = doc.compiler.compileExpression(callNode.args.elements[0], {});
                        if (nameValue instanceof StringValue && nameValue.isCompileTimeConstant()) {
                            let soundDef = AD.getSoundDefinition(nameValue.value, true);
                            if (soundDef) {
                                items.push(...soundDef.variants.map(name => 
                                    stringizeCompletionItem({
                                        label: name,
                                        kind: CompletionItemKind.Text,
                                        sortText: "\u0000"+name,
                                    }, node, doc)
                                ));
                            }
                        }
                    }
                }
                // potion ids
                else if (definition == POT_CONSTRUCTOR) {
                    // names
                    if (posIndexIsInListElement(callNode.args, index, 0)) {
                        items.push(...Object.values(AD.potions).map(pot => 
                            stringizeCompletionItem({
                                label: pot.id,
                                kind: CompletionItemKind.Text,
                                sortText: "\u0000"+pot.id,
                            }, node, doc)
                        ));
                    }
                }
                // particle stuff
                else if (definition == PAR_CONSTRUCTOR) {
                    let parNameArg = callNode.args.elements[0]?.getRealExpression();
                    
                    // TODO: actually compile this expression
                    let parName: string | undefined;
                    if (parNameArg && parNameArg instanceof AtomicExpression && parNameArg.token.type == TokenType.STRING_LITERAL) {
                        parName = parNameArg.token.value;
                    }

                    // particle name
                    if (posIndexIsInListElement(callNode.args, index, 0)) {
                        items.push(...Object.values(AD.particles).map(par => 
                            stringizeCompletionItem({
                                label: par.id,
                                kind: CompletionItemKind.Text,
                                sortText: "\u0000"+par.id,
                            }, node, doc)
                        ));
                    }
                    // field values 
                    else if (
                        binaryIsNamedArgument(closestBinary, callNode)
                        && (node.isChildOf(closestBinary.right) || node == closestBinary.operator)
                    ) {
                        let fieldName = closestBinary.left.token.value;
                        if (fieldName == "material") {
                            let validIds: Set<string> = PAR_MATERIAL_FIELD_TYPES[parName ?? ''] ?? BLOCK_OR_ITEM_IDS; // least sinful use of ?? operator
                            items.push(...validIds.values().map(
                                (id) => stringizeCompletionItem({
                                    label: id,
                                    kind: CompletionItemKind.Text,
                                    sortText: "\u0000"+id,
                                }, node, doc)
                            ))
                        }
                    } 
                    // field names
                    else if ( 
                        !(node instanceof Token && node.parent instanceof AtomicExpression && node.type != TokenType.IDENTIFIER)
                    ) {
                        let allowedFields = getAllowedParticleFields(AD.particles[parName?.toLowerCase() ?? ""]);
                        let existingArgs = getExistingNamedArgs(callNode.args);
                        for (const field of allowedFields) {
                            if (!existingArgs.includes(field)) {
                                items.push(particleFieldCompletions[field])
                            }
                        }
                    }
                }
                // item ids
                else if (definition == ITEM_CONSTRUCTOR) {
                    // names
                    if (posIndexIsInListElement(callNode.args, index, 0)) {
                        items.push(...VALID_ITEM_IDS.values().map(name => 
                            stringizeCompletionItem({
                                label: name,
                                kind: CompletionItemKind.Text,
                                sortText: "\u0000"+name,
                            }, node, doc)
                        ));
                    }
                }
                else if (definition.specialBehaviorKey == "litem") {
                    // library id
                    if (posIndexIsInListElement(callNode.args, index, 0)) {
                        doc.workspace.forEachItemLibrary(lib => {
                            if (!lib.parsedContents) return;
                            items.push(stringizeCompletionItem({
                                label: lib.parsedContents.id,
                                kind: CompletionItemKind.Text,
                                sortText: "\u0000"+name,
                            }, node, doc));
                        })
                    }
                    else if (posIndexIsInListElement(callNode.args, index, 1)) {
                        let libraryNameArg = callNode.args.elements[0];
                        if (libraryNameArg instanceof GroupExpression) libraryNameArg = libraryNameArg.getRealExpression();

                        if (libraryNameArg && libraryNameArg instanceof AtomicExpression && libraryNameArg.token.type == TokenType.STRING_LITERAL) {
                            let library = doc.workspace.allItemLibraryDatas()[libraryNameArg.token.value];
                            if (library) {
                                for (const id of Object.keys(library.items)) {
                                    items.push(stringizeCompletionItem({
                                        label: id,
                                        kind: CompletionItemKind.Text,
                                        sortText: "\u0000"+name,
                                    }, node, doc));
                                }
                            }
                        }
                    }
                }
            }

            if (node instanceof Token && (node.type == TokenType.STRING_LITERAL || node.type == TokenType.STYLED_LITERAL || node.type == TokenType.NUMERIC_LITERAL || node.type == TokenType.NUMEXPR_LITERAL)) {
                includeGenerics = false;
            }

            //=-----------------=\\
            //=- generic stuff -=\\
            //=-----------------=\\
            if (includeGenerics) {
                // keywords
                items.push(...keywordCompletions);
                
                // variables
                items.push(...generateVariableCompletions(envFrame, node.startPos));

                function addFromDefinition(name: string, def: Definition) {
                    items.push(generateDefinitionCompletion(name, def));
                    if (def.isNamespaceDefinition()) alreadyAddedNamespaces.add(def);
                }

                // namespace members
                let frame: EnvironmentFrame | null = envFrame;
                let lastNamespace: NamespaceDefinition | null = null;
                let alreadyAddedNamespaces: Set<NamespaceDefinition> = new Set();
                while (frame != null) {
                    for (const [ident, def] of frame.imports) addFromDefinition(ident,def);

                    // TODO(namespaces): handle name conflicts more gracefully
                    // TODO(namespaces): handle processes correctly (remember that global namespace needs to be treated different from custom namespaces)
                    if (frame.namespace) {
                        for (const [name, def] of frame.namespace.iterateMembers()) {
                            // namespaces parented to the global namespace need to be imported before they can be used
                            if (def instanceof NamespaceDefinition && frame.namespace.isGlobalNamespace() && !(lastNamespace && def.isAncestorOf(lastNamespace)))
                                continue;
                            addFromDefinition(name, def);
                        }

                        // if we skipped some namespaces since multiple segments were
                        // traveresed in a single frame (e.g. with namespace dingus.dongus {...}),
                        // take into account the namespaces that were skipped
                        if (lastNamespace) {
                            let namespaceToCheck: NamespaceDefinition | null = lastNamespace.parent;
                            while (namespaceToCheck && namespaceToCheck != frame.namespace) {
                                for (const [name, def] of namespaceToCheck.iterateMembers()) {
                                    addFromDefinition(name, def);
                                }
                                namespaceToCheck = namespaceToCheck.parent;
                            }
                        }

                        // typescript poopies in its panties if this cast isnt here which makes no sense
                        // cuz frame.namespace is already of type NamespaceDefinition but whatever it works
                        lastNamespace = frame.namespace as NamespaceDefinition;
                    }
                    
                    frame = frame.parent;
                }
                // include top-level namespaces which are not yet imported and auto-import them if selected
                for (const [name, def] of doc.workspace.typeProcessor.globalNamespace.iterateMembers()) {
                    if (!def.isNamespaceDefinition() || alreadyAddedNamespaces.has(def)) continue;
                    let item = generateDefinitionCompletion(name, def);

                    let insertIndex = 0;
                    let insertBefore = false;
                    for (const statement of doc.compiler.ast) {
                        if (!(statement instanceof ImportStatement)) break;
                        // insert in alphabeticalish order
                        if (statement.path instanceof NamespacePathExpression && statement.path.segments().toArray()[0].value.localeCompare(name) > 0) {
                            let statementPosition = doc.indexToLinePosition(statement.startPos);
                            insertIndex = statement.startPos - statementPosition.character;
                            insertBefore = true;
                            break;
                        }
                        insertIndex = statement.endPos;
                    }
                    if (!insertBefore && insertIndex > 0) {
                        let newlineIndex = doc.contents.indexOf("\n", insertIndex);
                        insertIndex = newlineIndex == -1 ? doc.contents.length : newlineIndex + 1;
                    }
                    let position = doc.indexToLinePosition(insertIndex);
                    item.additionalTextEdits = [{
                        range: {start: position, end: position},
                        newText: `import ${name};\n`
                    }];
                    items.push(item);
                }

                // global functions/processes
                for (const [name, [def]] of Object.entries(doc.workspace.typeProcessor.globalFunctions))
                    items.push(generateDefinitionCompletion(name, def, true));
                for (const [name, [def]] of Object.entries(doc.workspace.typeProcessor.globalProcesses))
                    items.push(generateDefinitionCompletion(name, def, true));

                // for loop actions
                let closestForLoop = node.getClosestAncestor(ForStatement);
                if (
                    closestForLoop
                    && (
                        node == closestForLoop.iteratorExpression
                        || (node instanceof Token && node.parent == closestForLoop.iteratorExpression)
                        || (node instanceof Token && node.parent instanceof AtomicExpression && node.parent.parent == closestForLoop.iteratorExpression)
                    )
                ) {
                    items.push(...Object.entries(REPEAT_ACTIONS).map(
                        ([name, data]) => {
                            let item = generateDefinitionCompletion(name, data.def);
                            item.sortText = "\u0001"+item.label;
                            return item;
                        }
                    ));
                }
            }

            // items.push(generateNamespaceTreeCompletionItem(doc.workspace.typeProcessor.globalNamespace));
            // items.push(generateSmallNamespaceMembersCompletionItem(doc.workspace.typeProcessor.globalNamespace));

            // final pass: filter out all deprecated items
            items = items.filter(item => item.data?.deprecationMessage === undefined);

            slog ("Returned",items.length,"items")
            let response: CompletionList = {
                isIncomplete: true,
                items: items as CompletionItem[]
            }

            return response
        })

        

        //==========[ special requests ]=========\\
        conn.onRequest("terracotta/convertValues", (param: string[]) => {
            let output: {dfType: string, value: string}[] = [];

            for (const rawValue of param) {
                let parsedValue = JSON.parse(rawValue);
                let converted = convertDFValue(parsedValue);
                if (converted != null) {
                    output.push({dfType: parsedValue.id, value: converted});
                }
            }

            return {values: output};
        })

        //==========[ document handling ]=========\\
        conn.onNotification("textDocument/didOpen",(param: DidOpenTextDocumentParams) => {
            let doc = this.getDocFromUri(param.textDocument.uri);
            if (!doc) return;
            doc.isOpen = true;
            doc.update([{text: param.textDocument.text}], param.textDocument.version);
        })

        conn.onNotification("textDocument/didChange", (param: DidChangeTextDocumentParams) => {
            let doc = this.getDocFromUri(param.textDocument.uri);
            if (!doc) return;
            doc.update(param.contentChanges, param.textDocument.version);
        })

        conn.onNotification("textDocument/didClose", (param: DidCloseTextDocumentParams) => {
            let doc = this.getDocFromUri(param.textDocument.uri);
            if (!doc) return;
            doc.isOpen = false;
        })

        //==========[ notification handling ]=========\\

        conn.onNotification("initialized",(param) => {
            this.showText("Terracotta language server successfully started!")
            this.log("Terracotta language server successfully started!")
            conn.sendNotification("loaded",{});
        })

        conn.onNotification("terracotta/updateConfiguration", (param: ServerTCConfiguration) => {
            for (const [k, v] of Object.entries(param)) {
                configuration[k] = v
            }
            this.reanalyzeAllFiles();
        })

        conn.onNotification("terracotta/exit", param => {
            process.exit(0)
        })
    }
    
    /** Reanalyzes every script in every workspace */
    reanalyzeAllFiles() {
        for (const workspace of this.workspaces.values()) {
            workspace.forEachScript(s => s.reparse());
        }
    }

    showText = (message: string, messageType: MessageType = MessageType.Info) => {
        this.connection.sendNotification("window/showMessage",{message: message.toString(),type: messageType})
    }

    log = (...message: string[]) => {
        this.connection.sendNotification("window/logMessage",{message: message.join(" "), type: MessageType.Log})
    }

    // todo: make this less bad
    getDocFromUri(uri: URI): TrackedDocument | null {
        for (const w of this.workspaces.values()) {
            for (const doc of w.documents.values()) {
                if (doc.uri == uri) {
                    return doc;
                }
            }
        }
        return null;
    }

    /** 
     * if the uri to a workspace is passed in, it will return that workspace
     * if the uri to a file inside a workspace is passed in, it will return the farthest down workspace that contains that file
     */
    getWorkspaceFromUri(uri: URI): WorkspaceManager | null {
        let closestWorkspace: WorkspaceManager | null = null;
        let closestLength: number = 0;
        for (const workspace of this.workspaces.values()) {
            if (uri == workspace.uri) return workspace;
            if (
                uri.startsWith(workspace.uri) 
                && uri.charAt(workspace.uri.length) == "/"
                && workspace.uri.length > closestLength
            ) {
                closestWorkspace = workspace;
                closestLength = workspace.uri.length;
            }
        }
        return closestWorkspace
    }

    getScriptFromUri(uri: URI): TrackedScript | null {
        let doc = this.getDocFromUri(uri);
        if (doc instanceof TrackedScript) return doc;
        return null;
    }

    getLibraryFromUri(uri: URI): TrackedItemLibrary | null {
        let doc = this.getDocFromUri(uri);
        if (doc instanceof TrackedItemLibrary) return doc;
        return null;
    }
}