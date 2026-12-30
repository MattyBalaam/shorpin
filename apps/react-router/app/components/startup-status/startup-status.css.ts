import { keyframes, style } from "@vanilla-extract/css";
import { vars } from "~/styles/theme.css";

const appear = keyframes({
  from: { opacity: 0 },
});

export const status = style({
  display: "grid",
  justifyItems: "center",
  gap: vars.spacing.md,
});

// Held back so an ordinary quick start doesn't flash text.
export const label = style({
  animation: `${appear} 0.2s 0.5s backwards`,
});
