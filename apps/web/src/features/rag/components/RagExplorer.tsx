'use client';

import { useState } from 'react';
import { FileBrowser } from './FileBrowser';
import { FileChunkViewer } from './FileChunkViewer';
import { useSettingsStore } from '@/store';
import { useTranslation } from '@/lib/i18n';

const RagExplorer = ({ projectId }: { projectId?: string }) => {
  const [selectedFile, setSelectedFile] = useState<string | null>(null);
  const language = useSettingsStore((s) => s.globalSettings.language);
  const { t } = useTranslation(language);

  return (
    <div className="flex h-full">
      <div className="w-1/3 min-w-[200px] border-e">
        <FileBrowser projectId={projectId} onFileSelect={setSelectedFile} />
      </div>
      <div className="flex-1">
        {selectedFile ? (
          <FileChunkViewer projectId={projectId} filePath={selectedFile} />
        ) : (
          <div className="text-muted-foreground flex h-full items-center justify-center">
            <p>{t('rag.selectFileToViewChunks')}</p>
          </div>
        )}
      </div>
    </div>
  );
};

export { RagExplorer };
