const DRIVE_API = 'https://www.googleapis.com/drive/v3/files';
const UPLOAD_API = 'https://www.googleapis.com/upload/drive/v3/files';
const FOLDER_NAME = 'QURE records';

// Cache folder id scoped to the active Drive token prefix so account switches never collide.
let cachedFolder: { key: string; id: string } | null = null;

export class DriveAuthError extends Error {
  constructor(message = 'Google Drive session expired. Please reconnect your Google account.') {
    super(message);
    this.name = 'DriveAuthError';
  }
}

function tokenKey(token: string): string {
  return token.slice(-16);
}

export function clearDriveCache(): void {
  cachedFolder = null;
}

async function parseDriveError(res: Response, fallback: string): Promise<Error> {
  const errBody = await res.json().catch(() => null);
  const message = errBody?.error?.message || fallback;
  if (res.status === 401) {
    clearDriveCache();
    return new DriveAuthError(message);
  }
  return new Error(`${message} (HTTP ${res.status})`);
}

export const ensureQuReFolder = async (token: string): Promise<string> => {
  const key = tokenKey(token);
  if (cachedFolder && cachedFolder.key === key) {
    return cachedFolder.id;
  }

  const escapedName = FOLDER_NAME.replace(/'/g, "\\'");
  const query = encodeURIComponent(
    `name = '${escapedName}' and mimeType = 'application/vnd.google-apps.folder' and trashed = false`
  );

  const res = await fetch(`${DRIVE_API}?q=${query}&fields=files(id,name)`, {
    headers: { Authorization: `Bearer ${token}` },
  });

  if (!res.ok) {
    throw await parseDriveError(res, 'Failed to access Google Drive.');
  }

  const data = await res.json();
  if (data.files && data.files.length > 0) {
    cachedFolder = { key, id: data.files[0].id };
    return cachedFolder.id;
  }

  const createRes = await fetch(`${DRIVE_API}?fields=id`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      name: FOLDER_NAME,
      mimeType: 'application/vnd.google-apps.folder',
      description: 'QuRe Encrypted Health Identity Ledger',
    }),
  });

  if (!createRes.ok) {
    throw await parseDriveError(createRes, 'Failed to create QuRe folder in Google Drive.');
  }

  const folder = await createRes.json();
  cachedFolder = { key, id: folder.id };
  return folder.id;
};

export const listDriveFiles = async (token: string, folderId: string) => {
  if (!folderId) return [];
  const escapedId = folderId.replace(/'/g, "\\'");
  const query = encodeURIComponent(`'${escapedId}' in parents and trashed = false`);
  const res = await fetch(`${DRIVE_API}?q=${query}&fields=files(id,name,mimeType)`, {
    headers: { Authorization: `Bearer ${token}` },
  });
  if (!res.ok) {
    throw await parseDriveError(res, 'Failed to list Google Drive files.');
  }
  const data = await res.json();
  return data.files || [];
};

export interface DriveUploadResult {
  fileId: string;
  shareEnabled: boolean;
}

export const uploadFile = async (
  token: string,
  folderId: string,
  file: File,
  options: { allowEncryptedProxyShare?: boolean } = {}
): Promise<DriveUploadResult> => {
  let targetFolderId = folderId;
  if (!targetFolderId) {
    targetFolderId = await ensureQuReFolder(token);
  }

  const metadata = {
    name: file.name,
    parents: [targetFolderId],
    mimeType: file.type || 'application/octet-stream',
  };

  // Use native FormData multipart upload (avoids slow base64 memory bloat for large PDFs)
  const form = new FormData();
  form.append('metadata', new Blob([JSON.stringify(metadata)], { type: 'application/json; charset=UTF-8' }));
  form.append('file', file);

  const res = await fetch(`${UPLOAD_API}?uploadType=multipart&fields=id`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${token}`,
    },
    body: form,
  });

  if (!res.ok) {
    throw await parseDriveError(res, 'Failed to upload file to Google Drive.');
  }

  const json = await res.json();
  if (!json?.id) {
    throw new Error('Google Drive did not return a file identifier.');
  }

  let shareEnabled = false;
  // Only grant reader link permission on AES-256-GCM encrypted ciphertext blobs
  // so clinical nodes can stream encrypted bytes via drive-proxy without ever
  // exposing plaintext medical data via a leaked URL.
  if (options.allowEncryptedProxyShare) {
    const permRes = await fetch(`${DRIVE_API}/${json.id}/permissions`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ role: 'reader', type: 'anyone' }),
    });
    shareEnabled = permRes.ok;
    if (!permRes.ok) {
      console.warn('Could not enable encrypted proxy link sharing:', permRes.status);
    }
  }

  return { fileId: json.id as string, shareEnabled };
};

export const downloadFile = async (token: string, fileId: string): Promise<Blob> => {
  const res = await fetch(`${DRIVE_API}/${encodeURIComponent(fileId)}?alt=media`, {
    headers: { Authorization: `Bearer ${token}` },
  });
  if (!res.ok) {
    throw await parseDriveError(res, 'Failed to download file from Google Drive.');
  }
  return await res.blob();
};

export const deleteDriveFile = async (token: string, fileId: string): Promise<void> => {
  const res = await fetch(`${DRIVE_API}/${encodeURIComponent(fileId)}`, {
    method: 'DELETE',
    headers: { Authorization: `Bearer ${token}` },
  });
  if (!res.ok && res.status !== 404) {
    throw await parseDriveError(res, 'Failed to remove file from Google Drive.');
  }
};
