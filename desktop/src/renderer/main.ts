import { mount } from "svelte";
import type { DesktopApi } from "../shared/ipc.js";
import DesktopApp from "./DesktopApp.svelte";
import { registerWebAudioFallback } from "./webAudioDecode.js";

const api = (window as unknown as { songSections?: DesktopApi }).songSections;
if (api) {
  registerWebAudioFallback(api);
}

const target = document.getElementById("app")!;
mount(DesktopApp, { target });
