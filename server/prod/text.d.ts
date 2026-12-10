// wrangler bundles these as their text (wrangler.toml's Text rule, and its default for .sql).
declare module "*.md" {
  const text: string;
  export default text;
}
declare module "*.sql" {
  const text: string;
  export default text;
}
