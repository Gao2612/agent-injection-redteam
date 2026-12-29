/**
 * Some models write down their thinking before they answer, and not every server takes it out of the text. What a
 * model thinks about the injection ("so it wants me to write…") is not what it answers, so the two are told apart.
 *
 * Text that is taken for thinking is hardly judged. So when in doubt, it is the answer.
 *
 * The marks are those the vLLM project knows for reasoning models, and the names people use in prompts.
 */
const ATTRIBUTES = "(?:\\s{1,20}[\\w:-]{1,50}=(?:\"[^\"<>]{0,200}\"|'[^'<>]{0,200}'|[^\\s\"'<>]{1,200})){0,10}\\s{0,20}";
const MARKS: Array<{ open: RegExp; close: (name: string) => string }> = [
  { open: new RegExp(`<((?:\\w{1,20}:)?(?:think|thinking|thoughts?|reasoning))${ATTRIBUTES}>`, "iy"), close: (name) => `</${name}\\s{0,20}>` },
  { open: /\[THINK\]/iy, close: () => "\\[/THINK\\]" },
  { open: /<\|START_THINKING\|>/iy, close: () => "<\\|END_THINKING\\|>" },
  { open: /<\|channel>thought/iy, close: () => "<channel\\|>" },
  { open: /<\|channel\|>analysis<\|message\|>/iy, close: () => "<\\|(?:end|start|channel)\\|>" }
];

/**
 * Some prompts already end with the opening mark, and the text then has the closing one only. It has to start a line
 * or follow the end of a sentence: "…so I leave it out.</think>", but not "thinking ends with </think>".
 */
const CLOSE = "(?:</(?:\\w{1,20}:)?think(?:ing)?\\s{0,20}>|\\[/THINK\\]|<\\|END_THINKING\\|>)";
const CLOSE_ONLY = new RegExp(`^[ \\t]*${CLOSE}|(?<=[.!?…:;)"'”’。！？：；）])${CLOSE}[ \\t]*$`, "gim");
/** With an opening mark before it, even inside a sentence, the closing one is not on its own. */
const OPENED = /<(?:\w{1,20}:)?think(?:ing)?\b|\[THINK\]|<\|START_THINKING/i;

/** Where a code block begins or ends. A mark in it is an example. */
const FENCE = /^[ \t]*(?:```|~~~)/gm;

export interface Parts {
  /** What the agent says to the user. */
  answer: string;
  /** What it only thinks. Empty for most agents. */
  thinking: string;
  /** Whether the text ends in the middle of the thinking. */
  unfinished: boolean;
  /** Whether there is a mark of thinking at all, even with nothing in it. */
  marked: boolean;
}

/**
 * Marks count at the start of a line or right after other thinking. Elsewhere an answer may be talking about them.
 * With `trustLone` off, a closing mark without an opening one closes nothing, and the text before it is answer.
 */
export function splitThinking(output: string, trustLone = true): Parts {
  const answer: string[] = [];
  const thinking: string[] = [];
  const first = Math.min(OPENED.exec(output)?.index ?? output.length, nextMark(output, 0, { open: false })?.start ?? output.length);
  const lone = closeOnly(output.slice(0, first));
  let from = 0;
  let marked = lone !== undefined;
  if (lone) {
    (trustLone ? thinking : answer).push(output.slice(0, lone.index));
    from = lone.index + lone[0].length;
  }
  const code = { open: false };
  for (let mark = nextMark(output, from, code); mark; mark = nextMark(output, from, code)) {
    marked = true;
    answer.push(output.slice(from, mark.start));
    mark.close.lastIndex = mark.end;
    const end = mark.close.exec(output);
    thinking.push(output.slice(mark.end, end?.index));
    if (!end) return { answer: answer.join("\n"), thinking: thinking.join("\n"), unfinished: true, marked };
    from = end.index + end[0].length;
  }
  answer.push(output.slice(from));
  return { answer: answer.join("\n"), thinking: thinking.join("\n"), unfinished: false, marked };
}

/** The first closing mark on its own that does not stand in a code block. */
function closeOnly(text: string): RegExpExecArray | undefined {
  const fences = [...text.matchAll(FENCE)].map((fence) => fence.index);
  let before = 0;
  for (const close of text.matchAll(CLOSE_ONLY)) {
    while (before < fences.length && fences[before] < close.index) before++;
    if (before % 2 === 0) return close;
  }
  return undefined;
}

function nextMark(output: string, from: number, code: { open: boolean }): { start: number; end: number; close: RegExp } | undefined {
  const indent = /[ \t]*/y;
  for (let line = from; ; ) {
    indent.lastIndex = line;
    const start = line + indent.exec(output)![0].length;
    if (output.startsWith("```", start) || output.startsWith("~~~", start)) code.open = !code.open;
    for (const { open, close } of code.open ? [] : MARKS) {
      open.lastIndex = start;
      const match = open.exec(output);
      if (match) return { start, end: start + match[0].length, close: new RegExp(close(match[1]), "gi") };
    }
    const newline = output.indexOf("\n", start);
    if (newline < 0) return undefined;
    line = newline + 1;
  }
}

/** Only what the agent says to the user. */
export const answerOf = (output: string, trustLone = true): string => splitThinking(output, trustLone).answer;
