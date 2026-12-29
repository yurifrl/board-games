{{- define "board-games.fullname" -}}{{ .Release.Name }}{{- end -}}

{{/*
Worker environment, shared by the sidecar container and the on-demand sync
Workflow so the two modes never drift. Callers add SYNC_ONCE for one-shot runs.
*/}}
{{- define "board-games.workerEnv" -}}
- name: DATA_DIR
  value: /data
- name: SYNC_INTERVAL_MS
  value: {{ (mul .Values.worker.intervalSeconds 1000) | quote }}
{{- include "board-games.databaseEnv" . }}
{{- include "board-games.obsidianEnv" . }}
- name: OBSIDIAN_USERS_NOTE
  value: {{ .Values.worker.usersNote | quote }}
- name: LUDOPEDIA_ACCESS_TOKEN
  valueFrom:
    secretKeyRef:
      name: {{ .Values.secretName }}
      key: LUDOPEDIA_ACCESS_TOKEN
      optional: true
- name: LUDOPEDIA_COOKIE
  valueFrom:
    secretKeyRef:
      name: {{ .Values.secretName }}
      key: LUDOPEDIA_COOKIE
      optional: true
- name: BGG_BEARER_TOKEN
  valueFrom:
    secretKeyRef:
      name: {{ .Values.secretName }}
      key: BGG_BEARER_TOKEN
      optional: true
{{- if .Values.assetsGcsBucket }}
- name: ASSETS_GCS_BUCKET
  value: {{ .Values.assetsGcsBucket | quote }}
- name: GOOGLE_APPLICATION_CREDENTIALS
  value: /var/secrets/gcp/key.json
{{- end }}
{{- end -}}

{{/* The vault repository, for every container that reads or writes notes. */}}
{{- define "board-games.obsidianEnv" }}
- name: OBSIDIAN_REPO
  value: {{ required "obsidian.repo (owner/name of the vault repository) is required" .Values.obsidian.repo | quote }}
- name: OBSIDIAN_BRANCH
  value: {{ .Values.obsidian.branch | quote }}
- name: OBSIDIAN_INVENTORY_FOLDER
  value: {{ .Values.worker.inventoryFolder | quote }}
# Optional so that a missing Secret stops syncing, not the whole site.
- name: OBSIDIAN_GITHUB_TOKEN
  valueFrom:
    secretKeyRef:
      name: {{ .Values.obsidian.secretName }}
      key: GITHUB_TOKEN
      optional: true
{{- end -}}

{{/* DATABASE_URL, for every container that reads or writes the catalog. */}}
{{- define "board-games.databaseEnv" -}}
{{- if .Values.databaseSecretName }}
- name: DATABASE_URL
  valueFrom:
    secretKeyRef:
      name: {{ .Values.databaseSecretName }}
      key: DATABASE_URL
{{- end }}
{{- end -}}
