/**
 * Pipeline templates ("Starter blueprints" and "Generate pipeline from task") are hidden for now.
 * Their code and self-tests are kept; set NEXT_PUBLIC_WHITTLE_TEMPLATES=true at build time to show them again.
 */
export const SHOW_PIPELINE_TEMPLATES = process.env.NEXT_PUBLIC_WHITTLE_TEMPLATES === "true";
