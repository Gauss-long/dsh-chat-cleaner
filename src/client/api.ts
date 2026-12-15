import type {
  ApiErrorBody,
  DeleteSessionRequest,
  DeleteSessionResponse,
  InspectSessionResponse,
} from '../shared/types.ts'

export class CleanerClientError extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly status: number,
    readonly details?: unknown,
  ) {
    super(message)
  }
}

interface ApiEnvelope<T> {
  readonly ok?: boolean
  readonly data?: T
  readonly error?: ApiErrorBody
}

async function postCleanerApi<T>(method: string, payload: unknown, signal?: AbortSignal): Promise<T> {
  const response = await fetch(`/conversation-cleaner/api/${method}`, {
    method: 'POST',
    credentials: 'same-origin',
    headers: {
      'Content-Type': 'application/json',
    },
    body: JSON.stringify(payload),
    ...(signal ? { signal } : {}),
  })

  let parsed: ApiEnvelope<T> | undefined
  try {
    parsed = (await response.json()) as ApiEnvelope<T>
  } catch {
    // Non-JSON response fallback handled below.
  }

  if (!response.ok || parsed?.ok !== true || parsed.data === undefined) {
    const err = parsed?.error
    throw new CleanerClientError(
      err?.code ?? `http-${String(response.status)}`,
      err?.message ?? `Request failed (${String(response.status)})`,
      response.status,
      err?.details,
    )
  }

  return parsed.data
}

export function inspectSession(
  sessionId: string,
  signal?: AbortSignal,
): Promise<InspectSessionResponse> {
  return postCleanerApi<InspectSessionResponse>('inspect', { sessionId }, signal)
}

export function deleteSession(
  request: DeleteSessionRequest,
  signal?: AbortSignal,
): Promise<DeleteSessionResponse> {
  return postCleanerApi<DeleteSessionResponse>('delete', request, signal)
}

export function openInspectedPath(
  sessionId: string,
  path: string,
  reveal = false,
): Promise<{ readonly opened: boolean; readonly revealed: boolean }> {
  return postCleanerApi<{ readonly opened: boolean; readonly revealed: boolean }>('open', {
    sessionId,
    path,
    reveal,
  })
}
