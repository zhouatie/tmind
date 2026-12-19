import React, { useState } from 'react';
import type { InstalledTool, ToolParamField } from '../types';
import { useModalEscape } from '../use-modal-escape';
import { Icon } from './Icon';
import { ToolConfigForm } from './ToolConfigForm';

export interface ToolConfigModalProps {
  tool: InstalledTool;
  onCancel: () => void;
  onSaved?: () => Promise<void> | void;
}

export const ToolConfigModal: React.FC<ToolConfigModalProps> = ({
  tool,
  onCancel,
  onSaved,
}) => {
  const configure = tool.manifest.configure;
  const [saving, setSaving] = useState(false);
  const [hasTable, setHasTable] = useState(() =>
    Boolean(configure?.params?.some((f) => f.type === 'table'))
  );

  useModalEscape(onCancel, { disabled: saving });

  const handleSchemaChange = (fields: ToolParamField[]) => {
    setHasTable(fields.some((f) => f.type === 'table'));
  };

  return (
    <div className="modal-backdrop" onMouseDown={onCancel}>
      <div
        className={`modal-panel ${hasTable ? 'modal-panel--wide' : ''}`}
        role="dialog"
        aria-modal="true"
        aria-label={configure?.title || tool.manifest.name}
        onMouseDown={(e) => e.stopPropagation()}
      >
        <div className="modal-header">
          <h2 className="modal-title">{configure?.title || tool.manifest.name}</h2>
          <button type="button" className="node-action-btn" title="关闭" onClick={onCancel}>
            <Icon name="close" />
          </button>
        </div>

        <ToolConfigForm
          tool={tool}
          onCancel={onCancel}
          onSaved={onSaved}
          onSavingChange={setSaving}
          onSchemaChange={handleSchemaChange}
        />
      </div>
    </div>
  );
};
