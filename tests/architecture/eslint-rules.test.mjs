import { expect, test } from "bun:test";
import { ESLint } from "eslint";

const eslint = new ESLint();
async function errors(file, code) {
 const [result] = await eslint.lintText(code, {filePath:file});
 return result.messages.filter(message => message.severity === 2);
}
test("ESLint architecture rules reject adversarial source in each layer", async () => {
 const cases = [
  ["src/station/domain/fixture.mjs", "Date.now(); setTimeout(f, 1); clearTimeout(x); setInterval(f, 1); clearInterval(x); process.env.X; randomUUID();"],
  ["host-omp/src/domain/fixture.mjs", "import fs from 'node:fs'; Date.now();"],
  ["host-omp-ui/src/station/domain/fixture.mjs", "import 'fs'; process.env.X;"],
  ["host-omp-ui/src/manager/domain/fixture.mjs", "randomUUID();"],
  ["src/station/fixture.mjs", "async function f(){ await x; for await (const x of y) {} }"],
  ["src/engine.mjs", "const f = async () => 1;"],
  ["host-omp/src/domain/fixture.mjs", "async function f() {}"],
  ["host-omp-ui/src/manager/station.mjs", "class X { x() {} x() {} }"],
  ["host-omp-ui/src/activation/plan.mjs", "const x = async () => {};"],
  ["src/station/foo-station.mjs", "import './bar-station.mjs';"],
  ["src/fixture.mjs", "import '@oh-my-pi/foo';"],
  ["host-omp/src/fixture.mjs", "import '../../src/index.mjs';"],
  ["host-omp-ui/src/fixture.mjs", "import 'herdchestra3';"],
  ["src/station/domain/fixture.mjs", "import '../../tickets/card-ticket.mjs';"],
 ];
 for (const [file, code] of cases) expect({file, rejected:(await errors(file,code)).length > 0}).toEqual({file,rejected:true});
 for (const code of ["Date.now()", "setTimeout(f,1)", "process.env.X", "randomUUID()", "import 'node:fs'"]) expect((await errors("src/station/domain/fixture.mjs",code)).length).toBeGreaterThan(0);
 expect(await errors("host-omp-ui/src/host/fixture.mjs", "async function hook(){ await work(); } ")).toEqual([]);
});
