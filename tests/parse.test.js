import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { parseVmMetrics } from '../functions/_lib/parse.js';
import worker, { parseVmMetrics as parseInWorker } from '../worker/ingest/src/index.js';

const fixture = readFileSync(new URL('./fixtures/node_exporter_standard.txt', import.meta.url), 'utf8');

test('parse: 基础字段（hostname / bootTime / 科学计数法）', () => {
	const m = parseVmMetrics(fixture);
	assert.equal(m.hostname, 'nas-node');
	assert.equal(m.bootTime, 1735660800);
});

test('parse: CPU 只累计 total/idle 并标记 idleValid', () => {
	const m = parseVmMetrics(fixture);
	assert.equal(m.cpu.idleValid, true);
	assert.ok(Math.abs(m.cpu.idle - (1234567.89 + 1111111.11)) < 1e-6);
	assert.ok(m.cpu.total > m.cpu.idle);
});

test('parse: 网络只选 WAN 网卡，忽略 lo/docker0/veth/tailscale，且 BigInt 不丢精度', () => {
	const m = parseVmMetrics(fixture);
	assert.equal(m.net.recv, 12345678901234567890n);
	assert.equal(m.net.sent, 5370000000n);
});

test('parse: 无 WAN 网卡时退回非忽略网卡', () => {
	const text = [
		'node_network_receive_bytes_total{device="lo"} 100',
		'node_network_transmit_bytes_total{device="lo"} 100',
		'node_network_receive_bytes_total{device="br-lan"} 200',
		'node_network_transmit_bytes_total{device="br-lan"} 300',
	].join('\n');
	const m = parseVmMetrics(text);
	assert.equal(m.net.recv, 200n);
	assert.equal(m.net.sent, 300n);
});

test('parse: 内存使用率', () => {
	const m = parseVmMetrics(fixture);
	assert.equal(m.memTotal, 8589934592);
	assert.equal(m.memAvail, 5368709120);
	assert.ok(Math.abs(m.memPct - 37.5) < 0.001);
});

test('parse: 温度保留原始读数（毫摄氏度由 sanitizeTemp 归一）', () => {
	const m = parseVmMetrics(fixture);
	assert.equal(m.temp, 42000);
});

test('parse: 文件系统优先根分区，忽略 tmpfs/overlay 伪文件系统', () => {
	const m = parseVmMetrics(fixture);
	assert.equal(m.fs.total, 107374182400);
	assert.equal(m.fs.avail, 53687091200);
});

test('parse: 空文本与异常行不抛错', () => {
	const m = parseVmMetrics('');
	assert.equal(m.hostname, null);
	assert.equal(m.cpu.idleValid, false);
	assert.equal(m.memPct, null);
	const m2 = parseVmMetrics('node_network_receive_bytes_total{device="eth0"} notanumber\nnode_memory_MemTotal_bytes 0');
	assert.equal(m2.net.recv, 0n);
	assert.equal(m2.memPct, null);
});

test('parse: Worker 内联副本与 functions/_lib/parse.js 行为一致（防漂移）', () => {
	const a = parseVmMetrics(fixture);
	const b = parseInWorker(fixture);
	assert.deepEqual(b, a);
});

test('worker 模块可加载（默认导出含 scheduled/fetch）', () => {
	assert.equal(typeof worker.scheduled, 'function');
	assert.equal(typeof worker.fetch, 'function');
});
