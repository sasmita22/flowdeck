import type { z } from "zod";
import type { settings } from "./settings.js";

export const defaultSettings: z.infer<typeof settings> = {
  instructions: "",
  model: "sonnet",
  produces: [],
};

export const defaultLabel = "Agent";
