{{/*
The agent's own environment: who it is, its git and GitHub identity, Remote Control, the office's
version (for the notices after an update), and its model and effort over the office's.
(dict "root" $ "agent" $agent)
*/}}
{{- define "wstack.agentEnv" -}}
{{- $values := .root.Values -}}
{{- $agent := .agent -}}
{{- $name := include "wstack.displayName" $agent -}}
- name: WSTACK_AGENT_ID
  value: {{ $agent.id | quote }}
- name: WSTACK_DISPLAY_NAME
  value: {{ $name | quote }}
- name: WSTACK_OFFICE_VERSION
  value: {{ .root.Chart.Version | quote }}
# the pod's grace period once it is stopped, which its handoff has to fit in
- name: WSTACK_SHUTDOWN_SECONDS
  value: {{ $values.shutdownSeconds | default 1260 | quote }}
{{- with (($agent.git | default dict).email | default ($values.git | default dict).email) }}
- name: WSTACK_GIT_EMAIL
  value: {{ . | quote }}
{{- end }}
{{- with (($agent.github | default dict).login | default ($values.github | default dict).login) }}
- name: WSTACK_GITHUB_LOGIN
  value: {{ . | quote }}
{{- end }}
{{- with $agent.remoteControl }}
{{- $remote := ternary $name . (kindIs "bool" .) }}
- name: WSTACK_REMOTE_CONTROL
  value: {{ $remote | quote }}
# Remote Control names sessions <prefix>-<two words>, the prefix the hostname otherwise
- name: CLAUDE_REMOTE_CONTROL_SESSION_NAME_PREFIX
  value: {{ $remote | quote }}
{{- end }}
{{- /* the office's env, its model and effort, then the agent's env, its model and effort: each key the agent's own when it has one */}}
{{- $office := dict }}
{{- with $values.model }}{{ $_ := set $office "ANTHROPIC_MODEL" . }}{{ end }}
{{- with $values.effort }}{{ $_ := set $office "CLAUDE_CODE_EFFORT_LEVEL" . }}{{ end }}
{{- $own := dict }}
{{- with $agent.model }}{{ $_ := set $own "ANTHROPIC_MODEL" . }}{{ end }}
{{- with $agent.effort }}{{ $_ := set $own "CLAUDE_CODE_EFFORT_LEVEL" . }}{{ end }}
{{- range $k, $v := merge (dict) $own ($agent.env | default dict) $office ($values.env | default dict) }}
- name: {{ $k }}
  value: {{ $v | quote }}
{{- end }}
{{- end }}

{{/* Where the agent's container mounts /shared and its secrets. ($agent) */}}
{{- define "wstack.agentMounts" -}}
- name: shared
  mountPath: /shared
# the agent's GitHub token, when the Secret github-<id> exists
- name: github
  mountPath: /run/wstack/github
  readOnly: true
{{- if .secrets }}
- name: secrets
  mountPath: /run/wstack/secrets
  readOnly: true
{{- end }}
{{- end }}

{{/* The volumes behind them. (dict "root" $ "agent" $agent) */}}
{{- define "wstack.agentVolumes" -}}
{{- $shared := .root.Values.shared | default dict -}}
{{- $agent := .agent -}}
{{- if $shared.hostPath }}
# a folder on the node that every agent reads and writes
- name: shared
  hostPath:
    path: {{ $shared.hostPath }}
    type: Directory
{{- else }}
- name: shared
  persistentVolumeClaim:
    claimName: shared
{{- end }}
- name: github
  secret:
    secretName: github-{{ $agent.id }}
    optional: true
    # 0440: the agent reads it through its group (fsGroup)
    defaultMode: 288
    items:
      - key: token
        path: token
{{- with $agent.secrets }}
# the agent's own secrets, as files: { <file>: <key in the Secret secrets-<id>> }
- name: secrets
  secret:
    secretName: secrets-{{ $agent.id }}
    defaultMode: 288
    items:
      {{- range $file, $key := . }}
      - key: {{ $key }}
        path: {{ $file }}
      {{- end }}
{{- end }}
{{- end }}
