// 零依赖静态检查（npm run lint）
// 1) 所有 JS 文件语法检查（node --check）
// 2) 禁止把密钥/环境文件提交入库
// 3) 禁止重新引入宽 CORS（Access-Control-Allow-Origin: *）
// 4) 校验 JSON 文件可解析
import { readdirSync, statSync, readFileSync, existsSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SKIP_DIRS = new Set(['node_modules', '.git', '.wrangler', 'backups', '.trae-html-share-packages', '.uploads']);
const FORBIDDEN_FILES = ['.dev.vars', '.env', '.env.production', '.env.local'];

const jsFiles = [];
const jsonFiles = [];
function walk(dir) {
	for (const name of readdirSync(dir)) {
		if (SKIP_DIRS.has(name)) continue;
		const p = path.join(dir, name);
		const st = statSync(p);
		if (st.isDirectory()) walk(p);
		else if (/\.(m?js)$/.test(name)) jsFiles.push(p);
		else if (name.endsWith('.json')) jsonFiles.push(p);
	}
}
walk(root);

let errors = 0;
const rel = p => path.relative(root, p).replace(/\\/g, '/');

for (const f of jsFiles) {
	try {
		execFileSync(process.execPath, ['--check', f], { stdio: 'pipe' });
	} catch (e) {
		errors++;
		console.error(`[syntax] ${rel(f)}\n${(e.stderr || '').toString().split('\n').slice(0, 4).join('\n')}`);
	}
}

for (const f of FORBIDDEN_FILES) {
	if (existsSync(path.join(root, f))) {
		errors++;
		console.error(`[secret] 发现不应提交的文件：${f}`);
	}
}

for (const f of jsFiles) {
	const text = readFileSync(f, 'utf8');
	if (/Access-Control-Allow-Origin['"]?\s*:\s*['"]\*['"]/.test(text)) {
		errors++;
		console.error(`[cors] ${rel(f)} 使用了通配 Access-Control-Allow-Origin: *`);
	}
}

for (const f of jsonFiles) {
	try {
		JSON.parse(readFileSync(f, 'utf8'));
	} catch (e) {
		errors++;
		console.error(`[json] ${rel(f)} 解析失败: ${e.message}`);
	}
}

if (errors) {
	console.error(`\nlint 失败：${errors} 个问题`);
	process.exit(1);
}
console.log(`lint 通过：${jsFiles.length} 个 JS、${jsonFiles.length} 个 JSON 文件检查正常`);
