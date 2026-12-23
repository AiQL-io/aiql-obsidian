// A note as AiQL takes it: what the person wrote explicitly, mapped as it is.
// Nothing of Obsidian's is imported here, so this is tested without it.

/** Where a link points: the path of a note in the vault, or none. */
export type Resolve = (link: string) => string | null;

/** A note, as Obsidian has read it. */
export type Source = {
  path: string;
  modified: number;
  /** The whole file, with its properties */
  text: string;
  /** Where the text proper begins, after the properties */
  bodyAt: number;
  properties: Record<string, unknown>;
  /** Links in the properties: `attendees.1` → `Omar` */
  propertyLinks: { key: string; link: string }[];
  /** Links and embeds in the text, and where each is */
  links: { link: string; at: number }[];
  /** Tags in the text, with `#` */
  tags: string[];
};

export type Options = {
  /** The property that says what a note is */
  typeProperty: string;
  /** Folder → type, and tag → type, for notes that don't say */
  folderTypes: Record<string, string>;
  tagTypes: Record<string, string>;
  /** Only these folders, when there are any; never those */
  include: string[];
  exclude: string[];
  /** Send no text, and no sentence around a link */
  structureOnly: boolean;
};

export type Link = { rel: string; to?: string; toName?: string; context?: string };

export type Item = {
  "@id": string;
  "@type"?: string;
  name: string;
  path: string;
  version: string;
  modifiedAt: string;
  properties: Record<string, unknown>;
  aliases: string[];
  tags: string[];
  links: Link[];
  text: string | null;
};

const TEXT_BYTES = 1_000_000;
const LINKS = 2_000;
const CONTEXT = 300;
/** Obsidian's own, and this plugin's */
const OWN = new Set(["tags", "tag", "aliases", "alias", "cssclasses", "cssclass", "position", "aiql"]);

export const nameOf = (path: string) => path.slice(path.lastIndexOf("/") + 1).replace(/\.md$/i, "");

const clean = (folder: string) => folder.trim().replace(/^\/+|\/+$/g, "");
const inside = (path: string, folder: string) => clean(folder) === "" || path.startsWith(`${clean(folder)}/`);

/** Whether a note is sent at all: its folder, and `aiql: false` in it. */
export function wanted(path: string, properties: Record<string, unknown> | undefined, options: Options) {
  const folders = options.include.filter((folder) => clean(folder));

  if (folders.length && !folders.some((folder) => inside(path, folder))) return false;
  if (options.exclude.some((folder) => clean(folder) && inside(path, folder))) return false;

  return properties?.aiql !== false;
}

export async function hash(value: unknown) {
  const bytes = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(JSON.stringify(value)));

  return [...new Uint8Array(bytes)]
    .slice(0, 12)
    .map((byte) => byte.toString(16).padStart(2, "0"))
    .join("");
}

/** The part of a version that a move leaves as it was. */
export const contentOf = (version: string) => version.split(".")[0] ?? "";

const list = (value: unknown): unknown[] => (value === undefined || value === null ? [] : Array.isArray(value) ? value : [value]);
const words = (value: unknown) =>
  list(value)
    .flatMap((one) => (typeof one === "string" ? one.split(",") : typeof one === "number" ? [String(one)] : []))
    .map((one) => one.trim())
    .filter(Boolean);
const unique = (values: string[]) => [...new Set(values)];
const isLink = (value: unknown) => typeof value === "string" && /^\s*(\[\[[^\]]+\]\]|\[[^\]]*\]\([^)]+\))\s*$/.test(value);

/** `[[Client|the client]]` → `Client` */
const unlinked = (value: string) => value.replace(/^\s*\[\[([^\]|#]+)[^\]]*\]\]\s*$/, "$1").trim();

function typeOf(source: Source, tags: string[], options: Options) {
  const said = list(source.properties[options.typeProperty]).find((one) => typeof one === "string" && one.trim());

  if (typeof said === "string") return nameOf(unlinked(said));

  // The deepest folder that has a type
  const folder = Object.keys(options.folderTypes)
    .filter((one) => clean(one) && inside(source.path, one))
    .sort((a, b) => clean(b).length - clean(a).length)[0];

  if (folder !== undefined) return options.folderTypes[folder];

  const typed = Object.fromEntries(Object.entries(options.tagTypes).map(([tag, type]) => [tag.replace(/^#/, "").toLowerCase(), type]));

  return tags.map((tag) => typed[tag.toLowerCase()]).find(Boolean);
}

/** The line a link is in, cut around it when it is long. */
function context(text: string, at: number) {
  const from = text.lastIndexOf("\n", at - 1) + 1;
  const end = text.indexOf("\n", at);
  const line = text.slice(from, end === -1 ? undefined : end);
  const start = line.length > CONTEXT ? Math.max(0, at - from - CONTEXT / 2) : 0;

  return line.slice(start, start + CONTEXT).trim();
}

/** The note, with the id given and the ids of what it links to. */
export async function toItem(source: Source, id: string, resolve: Resolve, idOf: (path: string) => string | null, options: Options): Promise<Item> {
  const tags = unique([...words(source.properties.tags), ...words(source.properties.tag), ...source.tags].map((tag) => tag.replace(/^#/, "")).filter(Boolean));
  const aliases = unique([...words(source.properties.aliases), ...words(source.properties.alias)]);
  const type = typeOf(source, tags, options);
  const links: Link[] = [];
  const seen = new Set<string>();

  const link = (rel: string, target: string, near?: string) => {
    // `Note#Heading` and `Note^block` are links to the note; `#Heading` alone, to this one
    const path = target.split(/[#^]/)[0]!.trim();

    if (!path || links.length >= LINKS || /^[a-z][a-z0-9+.-]*:/i.test(path)) return;

    const found = resolve(path);

    // A picture or another attachment isn't a note
    if (/\.[a-z0-9]{1,5}$/i.test(found ?? path) && !/\.md$/i.test(found ?? path)) return;

    const to = found ? idOf(found) : null;
    const key = `${rel}\n${to ?? nameOf(path).toLowerCase()}`;

    if (seen.has(key)) return;
    seen.add(key);
    links.push({ rel, ...(to ? { to } : { toName: nameOf(found ?? path) }), ...(near ? { context: near } : {}) });
  };

  for (const { key, link: target } of source.propertyLinks) {
    const rel = key.replace(/\.\d+$/, "");

    if (rel !== options.typeProperty && !OWN.has(rel.toLowerCase())) link(rel, target);
  }
  for (const { link: target, at } of source.links) link("linksTo", target, options.structureOnly ? undefined : context(source.text, at));

  const properties: Record<string, unknown> = {};

  for (const [key, value] of Object.entries(source.properties)) {
    if (key === options.typeProperty || OWN.has(key.toLowerCase())) continue;

    // A link is a relationship; what else a list holds stays a property
    const kept = Array.isArray(value) ? value.filter((one) => !isLink(one)) : isLink(value) ? null : value;

    if (kept !== null && kept !== undefined && kept !== "" && !(Array.isArray(kept) && !kept.length)) properties[key] = kept;
  }

  const body = source.text.slice(source.bodyAt).trim();
  const text = options.structureOnly || new TextEncoder().encode(body).length > TEXT_BYTES ? null : body;
  const item = {
    "@id": id,
    ...(type ? { "@type": type } : {}),
    name: nameOf(source.path),
    path: source.path,
    modifiedAt: new Date(source.modified).toISOString(),
    properties,
    aliases,
    tags,
    links,
    text,
  };
  // When it was touched isn't a change: a synced vault touches files by itself
  const { modifiedAt: _, ...told } = item;

  return { ...item, version: `${await contentHash(source)}.${await hash(told)}` };
}

/** What stays as it was when a note is moved while the plugin isn't running. */
export const contentHash = (source: Source) => hash([source.text.trim()]);
