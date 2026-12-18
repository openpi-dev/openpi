const defaults = [
  "Propose the best direct solution.",
  "Find a structurally different alternative.",
  "Challenge the premises and look for edge-case counterexamples.",
];
const usage =
  "Usage: /explore [2|3] [--] <topic> [| <angle 1> | <angle 2> [| <angle 3>]]";

export interface ExploreInput {
  readonly topic: string;
  readonly count?: 2 | 3;
  readonly angles?: readonly string[];
}

export function resolveExplore({
  topic,
  count,
  angles,
}: {
  topic: unknown;
  count?: unknown;
  angles?: unknown;
}) {
  const size =
    count === undefined ? (Array.isArray(angles) ? angles.length : 3) : count;
  if (typeof topic !== "string" || !topic.trim())
    throw new Error("A topic is required. " + usage);
  if (topic.length > 12000)
    throw new Error("Topic exceeds 12,000 characters. " + usage);
  if (size !== 2 && size !== 3)
    throw new Error(
      "Expected 2 or 3 paths. Use -- before a numeric topic. " + usage,
    );
  if (
    angles !== undefined &&
    (!Array.isArray(angles) || angles.length !== size)
  )
    throw new Error(`Expected exactly ${size} angles. ${usage}`);
  const custom =
    angles === undefined
      ? undefined
      : Array.from(angles, (angle, index) => {
          if (typeof angle !== "string" || !angle.trim())
            throw new Error(`Angle ${index + 1} is empty. ${usage}`);
          if (angle.length > 1000)
            throw new Error(
              `Angle ${index + 1} exceeds 1,000 characters. ${usage}`,
            );
          return angle.trim();
        });
  return {
    topic: topic.trim(),
    count: size,
    angles: custom ?? defaults.slice(0, size),
  } satisfies ExploreInput;
}

export function parseExplore(args: string) {
  const [head = "", ...angles] = args
    .trim()
    .split(/(?<!\\)\|/u)
    .map((part) => part.replaceAll("\\|", "|").trim());
  const prefix = /^([+-]?\d+(?:\.\d+)?)(?:\s+|$)/u.exec(head);
  if (prefix && !["2", "3"].includes(prefix[1]!))
    throw new Error(
      "Expected 2 or 3 paths. Use -- before a numeric topic. " + usage,
    );
  let topic = head.slice(prefix?.[0].length ?? 0);
  if (/^--(?:\s|$)/u.test(topic)) topic = topic.slice(2).trimStart();
  else if (topic.startsWith("--"))
    throw new Error("Unknown option. Use -- before a literal topic. " + usage);
  return resolveExplore({
    topic,
    count: prefix ? Number(prefix[1]) : undefined,
    angles: angles.length ? angles : undefined,
  });
}
