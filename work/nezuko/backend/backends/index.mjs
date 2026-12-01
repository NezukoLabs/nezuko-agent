import { BackendRegistry } from './registry.mjs';
import { PiAdapter } from './pi.mjs';
// usage：记用量的地方（usage.mjs）；评测和测试另起的服务可以不传，不传就不记。
export function createDefaultRegistry({nativeDbPath,tools=[],usage=null}){return new BackendRegistry([new PiAdapter(nativeDbPath,{tools,usage})]);}
