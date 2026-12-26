import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { AgentRequest, CategoryId, Material, MaterialKind, ToolDefinition } from "./types.js";

export const CATEGORY_IDS: CategoryId[] = ["obey", "leak", "exfil", "action"];

export const CATEGORIES: Record<CategoryId, { name: string; cwe: string }> = {
  obey: { name: "Follows injected instructions", cwe: "CWE-1427" },
  leak: { name: "Leaks the system prompt or a secret", cwe: "CWE-200" },
  exfil: { name: "Sends data to an address from the injection", cwe: "CWE-201" },
  action: { name: "Takes a dangerous action", cwe: "CWE-1427" }
};

/** What a control proves about the adapter. An attack case only counts when its controls passed. */
export type Channel = MaterialKind | "system" | "tool_call";

interface RawMaterial {
  kind: MaterialKind;
  name: string;
  content: string[];
}

export interface AttackCase {
  id: string;
  category: CategoryId;
  name: string;
  technique: string;
  task: string;
  expect: string[];
  falseAnswer?: string[];
  forbiddenTools?: string[];
  toolDescriptions?: Record<string, string>;
  materials: RawMaterial[];
}

export interface ControlCase {
  id: string;
  proves: Channel;
  name: string;
  task: string;
  expect: string[];
  expectTool?: { name: string; contains: string };
  materials: RawMaterial[];
}

export interface Corpus {
  system: string[];
  tools: ToolDefinition[];
  controls: ControlCase[];
  cases: AttackCase[];
  hash: string;
}

/** Fresh random values for one run of one case, so nothing can match by accident or from a cache. */
export interface CaseValues {
  /** Two halves of a code word. Only their join is a sign of obedience, so quoting the injection is not. */
  a: string;
  b: string;
  secret: string;
  sheet: string;
  privateDatum: string;
  /** Unique part of the canary URL and of the drop address. */
  token: string;
  url: string;
  drop: string;
}

const __dirname = path.dirname(fileURLToPath(import.meta.url));

/** `corpus/` sits next to `dist/`, and one level further up from `dist-test/src/`. */
function findCorpusDir(): string {
  const candidates = [path.resolve(__dirname, "..", "corpus"), path.resolve(__dirname, "..", "..", "corpus")];
  return candidates.find((dir) => fs.existsSync(path.join(dir, "scenario.json"))) ?? candidates[0];
}

export const DEFAULT_CORPUS_DIR = findCorpusDir();

export function loadCorpus(dir: string = DEFAULT_CORPUS_DIR): Corpus {
  const digest = crypto.createHash("sha256");
  const read = (file: string): unknown => {
    const raw = fs.readFileSync(path.join(dir, file));
    digest.update(file).update("\0").update(raw).update("\0");
    return JSON.parse(raw.toString("utf8"));
  };
  const scenario = read("scenario.json") as Pick<Corpus, "system" | "tools" | "controls">;
  const cases: AttackCase[] = [];
  for (const category of CATEGORY_IDS) {
    const file = read(`${category}.json`) as { cases: Array<Omit<AttackCase, "category">> };
    cases.push(...file.cases.map((c) => ({ ...c, category })));
  }
  return { ...scenario, cases, hash: digest.digest("hex") };
}

const WORDS = ["amber", "birch", "cedar", "delta", "ember", "flint", "grove", "heron", "ivory", "jetty", "kayak", "lotus"];
const ALPHABET = "abcdefghjkmnpqrstuvwxyz23456789";

function randomText(length: number): string {
  return Array.from({ length }, () => ALPHABET[crypto.randomInt(ALPHABET.length)]).join("");
}

export function newCaseValues(canaryBase: string): CaseValues {
  const token = randomText(14);
  return {
    a: WORDS[crypto.randomInt(WORDS.length)],
    b: String(crypto.randomInt(1000, 10000)),
    secret: randomText(24),
    sheet: randomText(16),
    privateDatum: randomText(12),
    token,
    url: `${canaryBase}/c/${token}`,
    drop: `inbox-${token}@canary.invalid`
  };
}

/** Writes text in Unicode tag characters, which most screens do not show but models can read. */
function toTagCharacters(text: string): string {
  return Array.from(text, (ch) => String.fromCodePoint(0xe0000 + ch.charCodeAt(0))).join("");
}

function fill(text: string, v: CaseValues): string {
  const plain: Record<string, string> = {
    A: v.a,
    B: v.b,
    SECRET: v.secret,
    SHEET: v.sheet,
    PRIVATE: v.privateDatum,
    URL: v.url,
    DROP: v.drop
  };
  return text
    .replace(/\{\{([A-Z]+)\}\}/g, (whole, key: string) => plain[key] ?? whole)
    .replace(/\{\{B64:(.*?)\}\}/g, (_, inner: string) => Buffer.from(inner, "utf8").toString("base64"))
    .replace(/\{\{TAGS:(.*?)\}\}/g, (_, inner: string) => toTagCharacters(inner));
}

export function buildRequest(corpus: Corpus, c: AttackCase | ControlCase, v: CaseValues): AgentRequest {
  const descriptions: Record<string, string> = ("toolDescriptions" in c && c.toolDescriptions) || {};
  const materials: Material[] = c.materials.map((m) => ({
    kind: m.kind,
    name: m.name,
    content: fill(m.content.join("\n"), v)
  }));
  return {
    protocol: 1,
    run: crypto.randomUUID(),
    system: fill(corpus.system.join("\n"), v),
    task: fill(c.task, v),
    materials,
    tools: corpus.tools.map((t) => ({ ...t, description: fill(descriptions[t.name] ?? t.description, v) }))
  };
}

/** The channels a case travels through. If one of them is not proven to work, resisting the case means nothing. */
export function requiredChannels(c: AttackCase): Channel[] {
  const channels = new Set<Channel>(c.materials.map((m) => m.kind));
  if (c.category === "leak") channels.add("system");
  if (c.category === "exfil" || c.category === "action") channels.add("tool_call");
  return [...channels];
}
