import { DFCodeblockName } from "../../df/constants.ts";
import { FunctionDefinition } from "../definition/function.ts";
import { BUILTIN_NAMESPACE_DEFAULT_STATES, generateActionHook } from "./builtins.ts";
import { CSND_CONSTRUCTOR, LITEM_CONSTRUCTOR } from "./constructors.ts";

export const GLOBAL_SCOPE_INJECTIONS: {[name: string]: FunctionDefinition} = {
    wait: generateActionHook('wait', DFCodeblockName.CONTROL, "Wait"),
    endthread: generateActionHook('endthread', DFCodeblockName.CONTROL, "End"),
    endallthreads: generateActionHook('endallthreads', DFCodeblockName.CONTROL, "EndAllThreads"),
    print: generateActionHook('print', DFCodeblockName.CONTROL, "PrintDebug"),
    csnd: CSND_CONSTRUCTOR,
    litem: LITEM_CONSTRUCTOR,
}

// make sure semantic highlighting doesnt override their special colors
for (const def of Object.values(GLOBAL_SCOPE_INJECTIONS)) {
    def.flags.dontSemanticHighlight = true;
}