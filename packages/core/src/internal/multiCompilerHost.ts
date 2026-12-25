import { API } from "typescript/sync";
import { ModuleKind as APIModuleKind, ModuleResolutionKind } from "typescript/sync";
import type { ResolveModuleNameResult as APIResolveModuleNameResult, RawCompilerOptions } from "typescript/sync";
import { ScriptKind } from "typescript/ast";
import type { SourceFile } from "typescript/ast";
import { createFileSystem } from "typescript/fs";
import { LRUCache } from "lru-cache";
import minimalLibDts from "./minimalLibDts.js";
import type { ModuleKind } from "../types.js";
import type { Package } from "../createPackage.js";

export interface ResolveModuleNameResult {
  resolution: APIResolveModuleNameResult;
  trace: string[];
}

export interface CompilerHosts {
  node10: CompilerHostWrapper;
  node16: CompilerHostWrapper;
  bundler: CompilerHostWrapper;
  findHostForFiles(files: string[]): CompilerHostWrapper | undefined;
}

export function createCompilerHosts(fs: Package): CompilerHosts {
  const node10 = new CompilerHostWrapper(fs, ModuleResolutionKind.Node10, APIModuleKind.CommonJS);
  const node16 = new CompilerHostWrapper(fs, ModuleResolutionKind.Node16, APIModuleKind.Node16);
  const bundler = new CompilerHostWrapper(fs, ModuleResolutionKind.Bundler, APIModuleKind.ESNext);

  return {
    node10,
    node16,
    bundler,
    findHostForFiles(files: string[]) {
      for (const host of [node10, node16, bundler]) {
        if (files.every((f) => host.getSourceFileFromCache(f) !== undefined)) {
          return host;
        }
      }
    },
  };
}

const caseInsensitive = /[A-Z]/.test("A".toLowerCase());
function toPath(fileName: string) {
  return caseInsensitive ? fileName.toLowerCase() : fileName;
}

export class CompilerHostWrapper {
  private programCache = new LRUCache<string, ReturnType<API["createProgram"]>>({ max: 2 });
  private sourceFileCache: Map<string, SourceFile> = new Map();
  private moduleResolutionCache: Record<
    /*FromFileName*/ string,
    Record</*Key*/ string, { resolution: APIResolveModuleNameResult; trace: string[] }>
  > = {};
  private readonly api: API;
  private readonly compilerOptions: RawCompilerOptions;
  private readonly resolvers = new Map<string, ReturnType<API["createModuleResolver"]>>();

  constructor(private fs: Package, moduleResolution: (typeof ModuleResolutionKind)[keyof typeof ModuleResolutionKind], moduleKind: (typeof APIModuleKind)[keyof typeof APIModuleKind]) {
    this.compilerOptions = {
      moduleResolution: moduleResolution as any,
      module: moduleKind as any,
      // So `sourceFile.externalModuleIndicator` is set to a node
      moduleDetection: "legacy" as any,
      target: "esnext" as any,
      resolveJsonModule: true,
      traceResolution: true,
    };
    const files = fs.listFiles().map((fileName): [string, string] => {
      const content =
        fileName === "/node_modules/typescript/lib/lib.d.ts" ? minimalLibDts : fs.readFile(fileName);
      return [fileName, content];
    });
    // Ensure a default lib is present for the resolver/program.
    if (!fs.fileExists("/node_modules/typescript/lib/lib.d.ts")) {
      files.push(["/node_modules/typescript/lib/lib.d.ts", minimalLibDts]);
    }
    this.api = new API({
      fs: createFileSystem(files) as any,
    } as any);
  }

  getCompilerOptions() {
    return this.compilerOptions;
  }

  getSourceFile(fileName: string): SourceFile | undefined {
    const path = toPath(fileName);
    const cached = this.sourceFileCache.get(path);
    if (cached) {
      return cached;
    }
    const content = fileName === "/node_modules/typescript/lib/lib.d.ts" ? minimalLibDts : this.fs.tryReadFile(fileName);
    if (content === undefined) {
      return undefined;
    }
    const retained = this.api.createSourceFile(fileName, content, { scriptKind: getScriptKind(fileName) as any });
    const sourceFile = retained.sourceFile;
    this.sourceFileCache.set(path, sourceFile);
    return sourceFile;
  }

  getSourceFileFromCache(fileName: string): SourceFile | undefined {
    return this.sourceFileCache.get(toPath(fileName));
  }

  getModuleKindForFile(fileName: string): ModuleKind | undefined {
    const extension = getAnyExtensionFromPath(fileName);
    const kind = getImpliedModuleKindFromExtension(extension);
    const isExtension = kind !== undefined;
    const detectedKind = kind ?? getPackageJsonImpliedKind(this.fs, fileName);
    const reasonPackageJsonFile = isExtension ? undefined : findPackageJson(this.fs, fileName);
    const reasonFileName = isExtension ? fileName : (reasonPackageJsonFile ?? fileName);
    const reasonPackageJsonType = reasonPackageJsonFile
      ? readPackageJsonType(this.fs, reasonPackageJsonFile)
      : undefined;
    return {
      detectedKind: detectedKind as ModuleKind["detectedKind"],
      detectedReason: isExtension ? "extension" : reasonPackageJsonType ? "type" : "no:type",
      reasonFileName,
    };
  }

  resolveModuleName(
    moduleName: string,
    containingFile: string,
    resolutionMode?: typeof APIModuleKind.ESNext | typeof APIModuleKind.CommonJS | number,
    noDtsResolution?: boolean,
    allowJs?: boolean,
  ): ResolveModuleNameResult {
    const moduleKey = this.getModuleKey(moduleName, resolutionMode as any, noDtsResolution, allowJs);
    const cached = this.moduleResolutionCache[containingFile]?.[moduleKey];
    if (cached) {
      return cached;
    }
    const resolver = this.getResolver(noDtsResolution, allowJs);
    const result = resolver.resolveModuleName(moduleName, containingFile, resolutionMode as any);
    const resolution: APIResolveModuleNameResult = {
      resolvedModule: result.resolvedModule,
      trace: result.trace,
    } as any;
    const trace = result.trace ?? [];
    const entry = { resolution, trace };
    (this.moduleResolutionCache[containingFile] ??= {})[moduleKey] = entry;
    return entry;
  }

  getTrace(
    fromFileName: string,
    moduleSpecifier: string,
    resolutionMode: typeof APIModuleKind.ESNext | typeof APIModuleKind.CommonJS | number | undefined,
  ): string[] | undefined {
    return this.moduleResolutionCache[fromFileName]?.[
      this.getModuleKey(moduleSpecifier, resolutionMode as any, /*noDtsResolution*/ undefined, /*allowJs*/ undefined)
    ]?.trace;
  }

  private getModuleKey(
    moduleSpecifier: string,
    resolutionMode: typeof APIModuleKind.ESNext | typeof APIModuleKind.CommonJS | undefined,
    noDtsResolution: boolean | undefined,
    allowJs: boolean | undefined,
  ) {
    return `${resolutionMode ?? 1}:${+!!noDtsResolution}:${+!!allowJs}:${moduleSpecifier}`;
  }

  private getResolver(noDtsResolution: boolean | undefined, allowJs: boolean | undefined) {
    const key = `${+!!noDtsResolution}:${+!!allowJs}`;
    let resolver = this.resolvers.get(key);
    if (!resolver) {
      resolver = this.api.createModuleResolver({
        ...this.compilerOptions,
        ...(noDtsResolution ? { noDtsResolution: true } : undefined),
        ...(allowJs ? { allowJs: true } : undefined),
      } as RawCompilerOptions);
      this.resolvers.set(key, resolver);
    }
    return resolver;
  }

  private getProgram(rootNames: readonly string[], options: RawCompilerOptions) {
    const key = JSON.stringify([rootNames, Object.entries(options).sort(([a], [b]) => a.localeCompare(b))]);
    let program = this.programCache.get(key);
    if (!program) {
      program = this.api.createProgram(rootNames as string[], options);
      this.programCache.set(key, program);
    }
    return program;
  }

  createPrimaryProgram(rootName: string) {
    return this.getProgram([rootName], this.compilerOptions);
  }

  createAuxiliaryProgram(rootNames: string[], extraOptions?: RawCompilerOptions) {
    const options = extraOptions ? { ...this.compilerOptions, ...extraOptions } : this.compilerOptions;
    return this.getProgram(rootNames, options);
  }

  getResolvedModule(sourceFile: { fileName: string }, moduleName: string, resolutionMode: any) {
    const program = this.getProgram([sourceFile.fileName], this.compilerOptions);
    return program.getResolvedModule(sourceFile.fileName, moduleName, resolutionMode) as any;
  }

  getModeForUsageLocation(fileName: string, usage: { pos: number; end: number; text: string }) {
    const program = this.getProgram([fileName], this.compilerOptions);
    return program.getModeForUsageLocation(fileName, usage as any) as any;
  }

  getProgramForFile(fileName: string) {
    return this.getProgram([fileName], this.compilerOptions);
  }
}

function getScriptKind(fileName: string): ScriptKind {
  const lower = fileName.toLowerCase();
  if (lower.endsWith(".mts") || lower.endsWith(".ts") || lower.endsWith(".cts")) return ScriptKind.TS;
  if (lower.endsWith(".tsx")) return ScriptKind.TSX;
  if (lower.endsWith(".mjs") || lower.endsWith(".js") || lower.endsWith(".cjs")) return ScriptKind.JS;
  if (lower.endsWith(".jsx")) return ScriptKind.JSX;
  if (lower.endsWith(".json")) return ScriptKind.JSON;
  return ScriptKind.TS;
}

function getAnyExtensionFromPath(fileName: string): string | undefined {
  const base = fileName.slice(fileName.lastIndexOf("/") + 1);
  const idx = base.lastIndexOf(".");
  if (idx <= 0) return undefined;
  if (base.endsWith(".d.ts")) return ".d.ts";
  if (base.endsWith(".d.mts")) return ".d.mts";
  if (base.endsWith(".d.cts")) return ".d.cts";
  return base.slice(idx);
}

function getImpliedModuleKindFromExtension(extension: string | undefined): ModuleKind["detectedKind"] | undefined {
  switch (extension) {
    case ".mts":
    case ".mjs":
    case ".d.mts":
      return APIModuleKind.ESNext as unknown as ModuleKind["detectedKind"];
    case ".cts":
    case ".cjs":
    case ".d.cts":
      return APIModuleKind.CommonJS as unknown as ModuleKind["detectedKind"];
    default:
      return undefined;
  }
}

function getPackageJsonImpliedKind(fs: Package, fileName: string): ModuleKind["detectedKind"] {
  return readPackageJsonType(fs, findPackageJson(fs, fileName)) === "module"
    ? (APIModuleKind.ESNext as unknown as ModuleKind["detectedKind"])
    : (APIModuleKind.CommonJS as unknown as ModuleKind["detectedKind"]);
}

function findPackageJson(fs: Package, fileName: string): string | undefined {
  let dir = fileName.slice(0, fileName.lastIndexOf("/"));
  while (dir) {
    const candidate = dir + "/package.json";
    if (fs.fileExists(candidate)) return candidate;
    const parent = dir.slice(0, dir.lastIndexOf("/"));
    if (parent === dir) break;
    dir = parent;
  }
  return undefined;
}

function readPackageJsonType(fs: Package, packageJsonPath: string | undefined): string | undefined {
  if (!packageJsonPath) return undefined;
  try {
    const json = JSON.parse(fs.readFile(packageJsonPath));
    return typeof json?.type === "string" ? json.type : undefined;
  } catch {
    return undefined;
  }
}
