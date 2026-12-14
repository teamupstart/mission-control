import { CATALOG_NAMES, type CatalogByName, type CatalogName } from "../../shared/home-dispatch-catalog.ts";
import { parseArgs, type FlagSpec } from "../args.ts";
import { emitJson, usageError } from "../present/output.ts";
import { bold, colorFor, dim } from "../present/style.ts";
import { nearest } from "../present/suggest.ts";
import { renderTable, type TableColumn, type TableRow } from "../present/table.ts";
import { failNamed, readCatalog } from "../resolve/named.ts";
import type { CliIo, CommandSpec } from "./types.ts";

// `mctl get`: the catalogs of named values every command accepts. Each is a read of
// `GET /dispatch/catalog/:name`, which builds it from the registry that owns the items, so this
// file lists nothing by hand and a new item shows up here without a change.

const USAGE = `mctl get (${CATALOG_NAMES.join("|")}) [--json] [--no-color]`;

const SPECS: readonly FlagSpec[] = [
  { name: "json", takesValue: false },
  { name: "no-color", takesValue: false },
];

/** The marker a catalog puts on its default, in a column of its own. */
const DEFAULT_MARK = "default";

type Rendered = readonly string[];

function table(columns: readonly TableColumn[], rows: readonly TableRow[], io: CliIo, color: boolean): Rendered {
  return renderTable(columns, rows, { maxWidth: io.columns, headerStyle: color ? bold : undefined });
}

function kinds(catalog: CatalogByName["kinds"], io: CliIo, color: boolean): Rendered {
  return table(
    [{ header: "SLUG" }, { header: "NAME" }, { header: "DEFAULT" }, { header: "DESCRIPTION", flexible: true, minWidth: 12 }],
    catalog.kinds.map((k) => [k.slug, k.name, k.default ? DEFAULT_MARK : "", k.blurb ?? ""]),
    io,
    color,
  );
}

function workflows(catalog: CatalogByName["workflows"], io: CliIo, color: boolean): Rendered {
  return table(
    [{ header: "SLUG" }, { header: "NAME", flexible: true, minWidth: 10 }, { header: "DEFAULT FOR" }],
    catalog.workflows.map((w) => [w.slug, w.name, w.defaultForKinds.join(", ")]),
    io,
    color,
  );
}

function models(catalog: CatalogByName["models"], io: CliIo, color: boolean): Rendered {
  const lines: string[] = [];
  for (const provider of catalog.providers) {
    if (lines.length > 0) lines.push("");
    const efforts = [
      provider.efforts.length > 0 ? `efforts: ${provider.efforts.join(", ")}` : "",
      provider.models.some((m) => m.default) ? "" : "default model: the provider's own choice",
    ]
      .filter((part) => part !== "")
      .map((part) => `  ${part}`)
      .join("");
    lines.push(`${color ? bold(provider.name) : provider.name} (${provider.slug})${color ? dim(efforts) : efforts}`);
    if (provider.models.length === 0) {
      lines.push("  no models listed");
      continue;
    }
    const rows = table(
      [{ header: "SLUG", flexible: true, minWidth: 10 }, { header: "NAME" }, { header: "DEFAULT" }],
      provider.models.map((m) => [m.slug, m.name, m.default ? DEFAULT_MARK : ""]),
      io,
      color,
    );
    lines.push(...rows.map((line) => `  ${line}`));
  }
  return lines;
}

function personas(catalog: CatalogByName["personas"], io: CliIo, color: boolean): Rendered {
  return table(
    [{ header: "SLUG" }, { header: "NAME", flexible: true, minWidth: 10 }, { header: "SOURCE" }],
    catalog.personas.map((p) => [p.slug, p.name, p.builtin ? "built in" : "yours"]),
    io,
    color,
  );
}

function repos(catalog: CatalogByName["repos"], io: CliIo, color: boolean): Rendered {
  return table(
    [{ header: "SLUG", flexible: true, minWidth: 8 }, { header: "NAME", flexible: true, minWidth: 8 }, { header: "DEFAULT" }, { header: "PATH", flexible: true, minWidth: 12 }],
    catalog.repos.map((r) => [r.slug, r.name, r.default ? DEFAULT_MARK : "", r.path]),
    io,
    color,
  );
}

function profiles(catalog: CatalogByName["profiles"], io: CliIo, color: boolean): Rendered {
  return table(
    [{ header: "SLUG" }, { header: "NAME", flexible: true, minWidth: 10 }, { header: "SOURCE" }],
    catalog.profiles.map((p) => [p.slug, p.name, p.builtin ? "built in" : "yours"]),
    io,
    color,
  );
}

/** What a catalog with nothing in it says, so an empty answer is never a blank screen. */
const EMPTY: Record<CatalogName, string> = {
  kinds: "No kinds.",
  workflows: "No published workflows. Publish one in Mission Control, then it is listed here.",
  models: "No providers.",
  personas: "No Personas.",
  repos: "No workspace repositories. Add a workspace root in Mission Control settings.",
  profiles: "No resident profiles.",
};

function isEmpty(catalog: CatalogByName[CatalogName]): boolean {
  return (Object.values(catalog)[0] as unknown[]).length === 0;
}

export const command: CommandSpec = {
  name: "get",
  summary: "List the named values commands accept",
  usage: USAGE,
  completion: { flags: SPECS, positionals: [{ values: CATALOG_NAMES }] },
  owner: "P10",
  implemented: true,
  run: async (argv, io: CliIo) => {
    const parsed = parseArgs(argv, SPECS);
    if (!parsed.ok) return usageError(io, "get", parsed.message, USAGE);
    const { flags, positionals } = parsed.args;
    const [word, ...extra] = positionals;
    if (word === undefined) {
      return usageError(io, "get", `missing the catalog to list. Valid catalogs: ${CATALOG_NAMES.join(", ")}`, USAGE);
    }
    if (extra.length > 0) return usageError(io, "get", `unexpected argument ${extra[0]}`, USAGE);
    const name = CATALOG_NAMES.find((n) => n === word.toLowerCase());
    if (name === undefined) {
      const close = nearest(word, CATALOG_NAMES, (n) => [n]);
      return usageError(io, "get", `unknown catalog ${word}.${close ? ` Did you mean ${close}?` : ""} Valid catalogs: ${CATALOG_NAMES.join(", ")}`, USAGE);
    }

    const read = await readCatalog(io, name);
    if (!read.ok) return failNamed(io, "get", USAGE, read);
    const catalog = read.value;
    if (flags.has("json")) {
      emitJson(io, catalog);
      return 0;
    }
    if (isEmpty(catalog)) {
      io.stdout(`${EMPTY[name]}\n`);
      return 0;
    }
    const color = colorFor(io, flags.has("no-color"));
    let lines: Rendered;
    switch (name) {
      case "kinds":
        lines = kinds(catalog as CatalogByName["kinds"], io, color);
        break;
      case "workflows":
        lines = workflows(catalog as CatalogByName["workflows"], io, color);
        break;
      case "models":
        lines = models(catalog as CatalogByName["models"], io, color);
        break;
      case "personas":
        lines = personas(catalog as CatalogByName["personas"], io, color);
        break;
      case "repos":
        lines = repos(catalog as CatalogByName["repos"], io, color);
        break;
      case "profiles":
        lines = profiles(catalog as CatalogByName["profiles"], io, color);
        break;
    }
    io.stdout(`${lines.join("\n")}\n`);
    return 0;
  },
};
