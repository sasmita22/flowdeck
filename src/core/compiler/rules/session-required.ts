import { isWorkflow } from "../../flow/structure.js";
import type { Rule, ValidationError } from "../validate.js";

const id = "session-required";

const message = "A workflow needs at least one session container to build.";

export const rule: Rule = {
  id,
  message,
  check: (flow): ValidationError[] =>
    isWorkflow(flow) && !flow.containers.some((container) => container.kind === "session")
      ? [{ rule: id, message }]
      : [],
};
