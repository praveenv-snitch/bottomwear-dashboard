// CI lint: no inline styles in new code.
//
// The inline-style mess in index.html and the JS template literals is the stated design
// debt of Part 1 -- 64 occurrences in index.html, 95 in allocation_script.js. The same
// colour ends up hardcoded in twenty places and no token change can reach it.
//
// SCOPE IS DELIBERATELY NEW CODE ONLY (public/v2/**). The existing files are not linted
// and are not retrofitted: all five inline `--al-*` uses live in allocation_script.js,
// which P5 deletes when Allocation Intelligence is retired, and most of index.html's are
// in sections P5 and P6 rewrite. Cleaning them now is work thrown away. Each section
// drops its inline styles as it is rewritten, and this lint holds the line in the
// meantime -- blunt, but it is the only thing that will.
//
// What is NOT a violation: `el.style.setProperty('--grow', n)`. Geometry proportional to
// a number cannot be a class, and routing it through a custom property keeps the actual
// presentation in app.css where a token change can reach it. A literal `style="..."`, a
// `style=` in a template literal, and a direct `.style.color = ` assignment all are.
//
// Usage:  node dev/lint_inline_styles.mjs [root]
// Exit 1 on any violation, with file:line and the offending text.

import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join, relative, sep } from 'node:path';

const LINTED = join('public', 'v2');
const EXTENSIONS = new Set(['.js', '.mjs', '.html', '.css']);

const RULES = [
    {
        id: 'inline-style-attribute',
        // style="..." or style='...' anywhere -- markup or template literal, same rule.
        pattern: /\bstyle\s*=\s*["'`]/g,
        message: 'inline style attribute; give the element a class in app.css',
    },
    {
        id: 'style-property-assignment',
        // el.style.color = ... but NOT el.style.setProperty('--x', ...), which is the
        // sanctioned escape hatch for data-driven geometry.
        pattern: /\.style\.(?!setProperty\b)[A-Za-z][A-Za-z0-9]*\s*=/g,
        message: 'direct style property assignment; use a class, or setProperty for a data-driven custom property',
    },
];

// Third-party code we vendor rather than write. These rules are about how THIS codebase
// styles elements; linting a minified library only ever produces noise, and the one thing
// we could do about a violation in it -- edit it -- is exactly what must not happen.
const SKIP_DIRS = new Set(['vendor', 'node_modules']);

function walk(dir, out = []) {
    for (const entry of readdirSync(dir)) {
        const full = join(dir, entry);
        if (statSync(full).isDirectory()) {
            if (!SKIP_DIRS.has(entry)) walk(full, out);
        } else if (EXTENSIONS.has(entry.slice(entry.lastIndexOf('.')))) out.push(full);
    }
    return out;
}

function lintFile(path, root) {
    const violations = [];
    const lines = readFileSync(path, 'utf8').split(/\r?\n/);
    lines.forEach((line, i) => {
        // A rule stated in a comment is not a violation of it. Checked before the rules
        // run so this file's own header does not fail the build it defines.
        const code = line.replace(/\/\/.*$/, '').replace(/\/\*[^*]*\*\//g, '');
        for (const rule of RULES) {
            rule.pattern.lastIndex = 0;
            let m;
            while ((m = rule.pattern.exec(code)) !== null) {
                violations.push({
                    file: relative(root, path).split(sep).join('/'),
                    line: i + 1,
                    rule: rule.id,
                    message: rule.message,
                    text: line.trim().slice(0, 100),
                });
            }
        }
    });
    return violations;
}

const root = process.argv[2] || process.cwd();
const target = join(root, LINTED);

let files;
try {
    files = walk(target);
} catch {
    console.error(`lint target not found: ${target}`);
    process.exit(2);
}

const violations = files.flatMap((f) => lintFile(f, root));

if (violations.length) {
    console.error(`\nInline-style lint FAILED -- ${violations.length} violation(s) in ${LINTED}:\n`);
    for (const v of violations) {
        console.error(`  ${v.file}:${v.line}  [${v.rule}]  ${v.message}`);
        console.error(`      ${v.text}`);
    }
    console.error('');
    process.exit(1);
}

console.log(`Inline-style lint OK -- ${files.length} file(s) in ${LINTED}, 0 violations.`);
