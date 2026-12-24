import * as fs from "node:fs/promises";
import * as path from "node:path";
import { Lexer } from "../parser/lexer.ts";
import { Statement } from "../ast/statement.ts";
import { Parser } from "../parser/parser.ts";
import { TypeProcessor } from "../typeProcessor/typeProcessor.ts";
import { ErrorType, TCError, TCManualError, TCStandaloneError } from "../error/error.ts";
import { CodeCompiler } from "./codeCompiler.ts";
import { DFCodeblockName, DFRank } from "../df/constants.ts";
import { ItemLibrary } from "./itemLibrary.ts";
import { RootNode } from "../ast/astNode.ts";
import { isSNBTValid } from "../util/snbtUtils.ts";
import { normalizeLineEndings } from "../util/utils.ts";

export type CompiledTemplate = string

// TODO: update this
export interface CompiledProjectTemplates {
    errors: TCError[];
    /** Key: event df name */
    playerEvents: {[key: string]: CompiledTemplate}
    /** Key: event df name */
    entityEvents: {[key: string]: CompiledTemplate}
    /** Key: event df name */
    gameEvents: {[key: string]: CompiledTemplate}
    /** Key: function name */
    functions: {[key: string]: CompiledTemplate}
    /** Key: function name */
    processes: {[key: string]: CompiledTemplate}
}

function parseItemLibrary(raw: unknown): ItemLibrary | string {
    const isObj = (v: unknown): v is Record<string, any> => !!v && typeof v === "object" && !Array.isArray(v);
    const isValidId = (id: unknown): id is string => typeof id === "string" && id.trim().length > 0 && !id.includes("\uFFFF");
    if (!isObj(raw) || !isValidId(raw.id) || (raw.compilationMode !== "item" && raw.compilationMode !== "variable") || !isObj(raw.items)) {
        return "Expected id, compilationMode ('item' or 'variable') and an items object.";
    }
    const items: ItemLibrary["items"] = Object.create(null);
    for (const [id, entry] of Object.entries(raw.items)) {
        if (!isValidId(id) || !isObj(entry) || typeof entry.data !== "string" || !Number.isSafeInteger(entry.version) || entry.version < 0) {
            return `Invalid item '${id}'. Expected string SNBT data and non-negative integer version.`;
        }
        items[id] = { data: entry.data, version: entry.version };
    }
    return { id: raw.id, compilationMode: raw.compilationMode, items };
}

export async function compileProject(projectPath: string, plotSize: number, rank: DFRank): Promise<CompiledProjectTemplates> {
    let roots: RootNode[] = [];
    let statements: Statement[] = [];
    let itemLibraries: {[id: string]: ItemLibrary} = Object.create(null);

    let errors: TCError[] = [];

    let files = await fs.readdir(projectPath, {recursive: true, withFileTypes: true})
    let lexer = new Lexer();
    let parser = new Parser([]);
        
    for (const file of files) {
        if (!file.isFile()) continue;
        if (!(file.name.endsWith(".tc") || file.name.endsWith(".tcil"))) continue;
        let fullPath = path.join(file.parentPath, file.name);
        let fileContents = normalizeLineEndings((await fs.readFile(fullPath)).toString());

        if (file.name.endsWith(".tc")) {
            lexer.tokenize(fileContents, fullPath);
            errors.push(...lexer.errors);
    
            
            parser.tokens = lexer.tokens;
            let root = parser.parse();
            root.scriptContents = fileContents;
            root.filePath = fullPath;
            errors.push(...parser.errors);
            statements.push(...root.statements);
            roots.push(root);
        }
        else if (file.name.endsWith(".tcil")) {
            try {
                let lib = parseItemLibrary(JSON.parse(fileContents));
                let libError = (msg: string) => errors.push(new TCManualError(0, fileContents.length, fileContents, fullPath, ErrorType.ITEM_LIBRARY, msg));
                if (typeof lib === "string") {
                    libError(`Error in item library at ${file.name}: ${lib}`);
                } else if (lib.id in itemLibraries) {
                    libError(`Multiple item libraries with id '${lib.id}'`);
                } else {
                    itemLibraries[lib.id] = lib;
                    // validate item data
                    for (let [id, item] of Object.entries(lib.items)) {
                        let result = isSNBTValid(item.data);
                        if (result !== true) {
                            libError(`Error in item library '${lib.id}': item '${id}' has invalid NBT data. \n > ${result}`);
                        }
                    }
                }
            } catch (error) {
                let errorString = `${error}`;
                let pos = 0;
                let posMatch = [...errorString.matchAll(/at position (\d+) \(line \d+ column \d+\)$/g)];
                if (posMatch.length > 0) {
                    pos = parseInt(posMatch[0][1]);
                }
                errors.push(new TCManualError(pos, pos+1, fileContents, fullPath, ErrorType.ITEM_LIBRARY, `Internal error compiling item library at ${file.name}: ${error}`))
            }
        }
    }

    let typeProcessor = new TypeProcessor();
    typeProcessor.collectionStage(roots);
    typeProcessor.evaluationStage()
    errors.push(...typeProcessor.errors);

    let codeCompiler = new CodeCompiler(statements, {
        types: typeProcessor, 
        rank: rank,
        getItemLibraries: () => itemLibraries,
        optimizationsEnabled: true
    });
    for (const lib of Object.values(itemLibraries)) codeCompiler.compileItemLibrary(lib);
    let templates = codeCompiler.compile({outputFormat: "GZIP", splitToLength: plotSize});
    errors.push(...codeCompiler.errors);

    return {
        errors: errors,
        playerEvents: templates.get(DFCodeblockName.PLAYER_EVENT)!,
        entityEvents: templates.get(DFCodeblockName.ENTITY_EVENT)!,
        gameEvents: templates.get(DFCodeblockName.GAME_EVENT)!,
        functions: templates.get(DFCodeblockName.FUNCTION)!,
        processes: templates.get(DFCodeblockName.PROCESS)!,
    }
}