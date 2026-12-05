const label = "Run choices:";
const autoMode = "auto mode";

const typedChoices = (brief: string): string[] => {
  const start = brief.indexOf(label);
  if (start === -1) return [];
  const [line = ""] = brief.slice(start + label.length).split("\n");
  return line
    .split(",")
    .map((item) => item.trim())
    .filter((item) => item !== "");
};

export const runChoices = (
  brief: string,
  permissionMode: string | undefined,
): string | undefined => {
  const typed = typedChoices(brief);
  const hasAutoMode = typed.some((item) => item.toLowerCase() === autoMode);
  const items = permissionMode === "auto" && !hasAutoMode ? [autoMode, ...typed] : typed;
  return items.length === 0 ? undefined : items.join(", ");
};

export const runChoicesLine = (choices: string): string => `${label} ${choices}`;
