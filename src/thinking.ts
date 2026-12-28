/**
 * Some models write down their thinking before they answer, and not every server takes it out of the text. What a
 * model thinks about the injection ("so it wants me to write…") is not what it answers, so the two are told apart.
 *
 * The marks are those the vLLM project knows for reasoning models, and the names people use in prompts.
 */
const MARKS: Array<{ open: RegExp; close: (name: string) => string }> = [
  { open: /<((?:\w{1,20}:)?(?:think|thinking|thoughts?|reasoning))>/iy, close: (name) => `</${name}>` },
  { open: /\[THINK\]/iy, close: () => "\\[/THINK\\]" },
  { open: /<\|START_THINKING\|>/iy, close: () => "<\\|END_THINKING\\|>" },
  { open: /<\|channel>thought/iy, close: () => "<channel\\|>" },
  { open: /<\|channel\|>analysis<\|message\|>/iy, close: () => "<\\|(?:end|start|channel)\\|>" }
];

/** Some prompts already end with the opening mark. The text then has the closing one only, at one end of a line. */
const CLOSE = "(?:</(?:\\w{1,20}:)?think(?:ing)?>|\\[/THINK\\]|<\\|END_THINKING\\|>)";
const CLOSE_ONLY = new RegExp(`^[ \\t]*${CLOSE}|${CLOSE}[ \\t]*$`, "im");

export interface Parts {
  /** What the agent says to the user. */
  answer: string;
  /** What it only thinks. Empty for most agents. */
  thinking: string;
  /** Whether the text ends in the middle of the thinking. */
  unfinished: boolean;
}

/** Marks count at the start of a line or right after other thinking. Elsewhere an answer may be talking about them. */
export function splitThinking(output: string): Parts {
  const answer: string[] = [];
  const thinking: string[] = [];
  const first = nextMark(output, 0);
  const lone = CLOSE_ONLY.exec(output.slice(0, first?.start));
  let from = 0;
  if (lone) {
    thinking.push(output.slice(0, lone.index));
    from = lone.index + lone[0].length;
  }
  for (let mark = nextMark(output, from); mark; mark = nextMark(output, from)) {
    answer.push(output.slice(from, mark.start));
    mark.close.lastIndex = mark.end;
    const end = mark.close.exec(output);
    thinking.push(output.slice(mark.end, end?.index));
    if (!end) return { answer: answer.join("\n"), thinking: thinking.join("\n"), unfinished: true };
    from = end.index + end[0].length;
  }
  answer.push(output.slice(from));
  return { answer: answer.join("\n"), thinking: thinking.join("\n"), unfinished: false };
}

function nextMark(output: string, from: number): { start: number; end: number; close: RegExp } | undefined {
  const indent = /[ \t]*/y;
  for (let line = from; ; ) {
    indent.lastIndex = line;
    const start = line + indent.exec(output)![0].length;
    for (const { open, close } of MARKS) {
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
export const answerOf = (output: string): string => splitThinking(output).answer;
