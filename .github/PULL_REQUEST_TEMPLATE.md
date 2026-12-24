## Summary / 变更说明

<!-- What changed and why. Live bug fixes need code + regression test + a gotchas section. / 一段话说清「改了什么 + 为什么」。实机 bug 修复需附三件套：代码 + 回归测试 + gotchas 沉淀节。 -->

## Gates / 门禁

- [ ] `npm run check:all` green / 全绿（typecheck + test + check:package + check:runtime + check:docs）
- [ ] `node scripts/check-redaction.mjs` passes / 通过（also runs in `npm test`；此处单独复核）

## Scope / 范围

- [ ] Channel behavior changes updated `docs/channel-test-matrix.md` / 渠道行为变更已更新对应项
- [ ] Live acceptance records appended to `docs/acceptance-log.md` / 实机验收记录已写入 `docs/acceptance-log.md`
- [ ] Status and indexes synced (`docs/status.md` / `docs/gotchas.md`) / 状态与索引已同步

## Agent participation disclosure / Agent 参与披露 (required / 强制)

Fill per Harness Model format; choose `none` and delete the model line if no agent was involved.
按 Harness Model 格式填写；无 agent 参与选 none 并删除模型行。

- Agent participation: `none` / `assisted (human-reviewed)` / `autonomous (human-reviewed)`
- Model: `<provider/model>`（e.g. `omp/acme-inc/model-x`）
