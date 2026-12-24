import { Definition, FunctionDefinition } from "./definition.ts";

export class Namespace {
    static registry: {[identifier: string]: Namespace} = Object.create(null);

    constructor(
        public identifier: string,
        public members: {[identifier: string]: Definition} = {},
        public nameFunction: FunctionDefinition | null = null,
    ) {
        if (identifier in Namespace.registry) {
            throw new Error(`Attempted to register duplicate namespace '${identifier}'`);
        }
        Object.setPrototypeOf(this.members, null);
        Namespace.registry[identifier] = this;
    }
}