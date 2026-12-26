// packages/ui/src/components/ContextPreviewModal.tsx — 显式上下文挂载预览弹窗（仅在 aux_pane 具备 updateModelContext 时呈现）

import type { BoardController } from '../controller.ts';
import type { BoardViewSnapshot } from '../state-store.ts';
import { copyPlainText } from './live-clock.tsx';

export interface ContextPreviewModalProps {
  readonly snapshot: BoardViewSnapshot;
  readonly controller: BoardController;
}

export function ContextPreviewModal({ snapshot, controller }: ContextPreviewModalProps) {
  const draft = snapshot.pendingContextDraft;
  if (!snapshot.canUpdateModelContext || !draft) {
    return null;
  }

  const handleCopyOnly = (): void => {
    const valid = controller.validateContextDraftForUse(draft);
    if (!valid.ok) {
      return;
    }
    void copyPlainText(draft.text).then((ok) => {
      controller.notifyStatus(
        ok ? `已复制纯文本上下文：${draft.label}` : '当前环境不支持自动复制，请手动选择预览正文。',
      );
      controller.closeContextPreview();
    });
  };

  return (
    <div
      className="ov-modal-backdrop"
      data-context-preview-backdrop="true"
      onClick={(ev) => {
        if (ev.target === ev.currentTarget) {
          controller.closeContextPreview();
        }
      }}
    >
      <div
        className="ov-modal-card"
        role="dialog"
        aria-modal="true"
        aria-label="预览挂载到对话的上下文"
        data-context-preview-modal="true"
      >
        <div className="ov-modal-head">
          <h3>预览将挂载到下次对话的上下文</h3>
          <button
            type="button"
            className="ov-btn ov-btn-ghost"
            data-action="close-context-preview"
            onClick={() => controller.closeContextPreview()}
          >
            关闭
          </button>
        </div>

        <div className="ov-modal-meta">
          <div className="ov-modal-meta-row">
            <span className="ov-subtle">胶囊标题</span>
            <strong data-preview-label="true">{draft.label}</strong>
          </div>
          <div className="ov-modal-meta-row">
            <span className="ov-subtle">胶囊说明</span>
            <span data-preview-description="true">{draft.description}</span>
          </div>
        </div>

        <div className="ov-modal-body">
          <div className="ov-subtle">完整注入正文（纯自然语言，绝不自动发送消息）：</div>
          <pre className="ov-context-preview-text" data-preview-text="true">
            {draft.text}
          </pre>
        </div>

        <div className="ov-modal-foot">
          <button
            type="button"
            className="ov-btn ov-btn-ghost"
            data-action="cancel-context-preview"
            onClick={() => controller.closeContextPreview()}
          >
            取消
          </button>
          <button
            type="button"
            className="ov-btn"
            data-action="copy-preview-context"
            onClick={handleCopyOnly}
          >
            仅复制纯文本
          </button>
          <button
            type="button"
            className="ov-btn ov-btn-primary"
            data-action="confirm-attach-context"
            onClick={() => void controller.attachModelContext(draft)}
          >
            挂载到下次对话
          </button>
        </div>
      </div>
    </div>
  );
}
