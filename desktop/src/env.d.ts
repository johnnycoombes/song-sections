declare module "*.svelte" {
  import type { Component } from "svelte";
  const component: Component<Record<string, unknown>>;
  export default component;
}

declare module "*.css";
declare module "*.html" {
  const content: string;
  export default content;
}

declare const __DEV__: boolean;
