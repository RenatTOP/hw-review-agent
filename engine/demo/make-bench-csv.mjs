// Generates demo bench data for the 24 V -> 5 V / 6 A buck (power board rev A).
// Numbers are illustrative but physically plausible: efficiency drops at high Vin
// (switching losses), ripple grows with Vin, the RC-snubber resistor heats with Vin².
import { writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const eff = { 18: [90.5, 93.4, 93.8, 93.6], 24: [89.0, 92.6, 93.0, 92.7], 36: [85.8, 90.9, 91.8, 91.4] };
const ripple = { 18: [18, 20, 22, 24], 24: [24, 27, 30, 33], 36: [36, 41, 47, 56] };
const vout = { 18: [5.01, 5.0, 4.99, 4.98], 24: [5.01, 5.0, 4.99, 4.98], 36: [5.01, 5.0, 4.99, 4.97] };
const tQ1 = { 18: [31, 38, 46, 55], 24: [32, 40, 49, 59], 36: [35, 45, 63, 71] };
const tL1 = [30, 38, 50, 64];
const tR5 = { 18: 48, 24: 61, 36: 92 };
const loads = [1.5, 3, 4.5, 6];

const lines = ['Vin (V),Iin (A),Vout (V),Iout (A),Ripple (mVpp),Ta (°C),T_Q1 (°C),T_L1 (°C),T_R5 (°C)'];
for (const vin of [18, 24, 36]) {
  loads.forEach((iout, k) => {
    const vo = vout[vin][k];
    const iin = (vo * iout) / ((eff[vin][k] / 100) * vin);
    lines.push([vin, iin.toFixed(4), vo, iout, ripple[vin][k], 25, tQ1[vin][k], tL1[k], tR5[vin]].join(','));
  });
}
const out = join(dirname(fileURLToPath(import.meta.url)), 'bench-revA.csv');
writeFileSync(out, lines.join('\n') + '\n');
console.log(`Wrote ${lines.length - 1} points to ${out}`);
