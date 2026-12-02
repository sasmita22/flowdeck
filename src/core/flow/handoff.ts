import { runsFolder } from "../run/workspace.js";
import { activeRunFile, appHandoffFolder, handoffFolderName } from "../run/run-folder.js";

const runs = runsFolder("..");

export const handoffFolderLine = (kind: "workspace" | "session" = "session"): string =>
  `Hand-off files are read and written in \`${runs}/<ticket>/${handoffFolderName}/\`, where \`<ticket>\` is the text of \`${runs}/${activeRunFile}\`; when \`${runs}/${activeRunFile}\` is missing, they go in \`${runs}/${appHandoffFolder}/\`. These paths are relative to the folder this session starts in, ${kind === "workspace" ? "the workspace folder" : "its worktree"}.`;
