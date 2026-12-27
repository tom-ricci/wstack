{{/*
What runs an agent's session: its own harness, the office's, or claude. (dict "root" $ "agent" $agent)
*/}}
{{- define "wstack.harnessOf" -}}
{{- .agent.harness | default .root.Values.harness | default "claude" -}}
{{- end }}

{{/*
The skills and MCP servers the agent gets (parts/desk/extras.ts), as JSON: the office's and its own,
its own winning by name, and false leaving out one of the office's. (dict "root" $ "agent" $agent)
*/}}
{{- define "wstack.extras" -}}
{{- $agent := .agent -}}
{{- $values := .root.Values -}}
{{- $extras := dict -}}
{{- range $key := list "skills" "mcpServers" -}}
{{- $all := dict -}}
{{- range $from := list (index $values $key) (index $agent $key) -}}
{{- range $name, $what := ($from | default dict) -}}
{{- if kindIs "bool" $what }}{{ $_ := unset $all $name }}{{ else }}{{ $_ := set $all $name $what }}{{ end -}}
{{- end -}}
{{- end -}}
{{- if $all }}{{ $_ := set $extras $key $all }}{{ end -}}
{{- end -}}
{{- if hasKey ($extras.mcpServers | default dict) "discord" }}{{ fail (printf "mcpServers: %s can't have one named discord, which is the office's own tools" $agent.id) }}{{ end -}}
{{- toJson $extras -}}
{{- end }}

{{/*
The agent's own environment: who it is, its git and GitHub identity, Remote Control, the office's
version (for the notices after an update), what runs its session, and its model, effort and fast
mode over the office's.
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
{{- $logs := $values.logs | default dict }}
{{- if $logs.enabled }}
# the office's logs (logs.yaml): where its transcripts go (parts/desk/ship-logs.ts), as itself
- name: WSTACK_LOGS_URL
  value: http://logs.{{ .root.Release.Namespace }}.svc:8770
- name: WSTACK_LOGS_TOKEN
  valueFrom: { secretKeyRef: { name: logs, key: {{ $agent.id }} } }
# where it may read them again (wstack-logs): its own, with the same token
- name: WSTACK_LOGS_STORE
  value: http://logs-store.{{ .root.Release.Namespace }}.svc:8123
{{- if has $agent.id ($logs.readers | default list) }}
# and it may read everyone's
- name: WSTACK_LOGS_STORE_PASSWORD
  valueFrom: { secretKeyRef: { name: logs, key: store.reader } }
{{- end }}
{{- end }}
{{- if (include "wstack.host" (dict "root" .root "agent" $agent) | fromJson).blind }}
# blind research runs (parts/desk/blind.ts): the tools, and the runs' gateway on the pod's address
- name: WSTACK_BLIND
  value: "1"
- name: WSTACK_BLIND_PORT
  value: {{ ($values.blind | default dict).port | default 8791 | quote }}
- name: WSTACK_POD_IP
  valueFrom:
    fieldRef:
      fieldPath: status.podIP
{{- end }}
{{- $harness := include "wstack.harnessOf" (dict "root" .root "agent" $agent) }}
- name: WSTACK_HARNESS
  value: {{ $harness | quote }}
{{- /* the office's env, its model and effort, then the agent's env, its model and effort: each key the agent's own when it has one. The model and effort are its harness's */}}
{{- $modelKey := ternary "WSTACK_CODEX_MODEL" "ANTHROPIC_MODEL" (eq $harness "codex") }}
{{- $effortKey := ternary "WSTACK_CODEX_EFFORT" "CLAUDE_CODE_EFFORT_LEVEL" (eq $harness "codex") }}
{{- $officeDefaults := ternary ($values.codex | default dict) (dict "model" $values.model "effort" $values.effort) (eq $harness "codex") }}
{{- $office := dict }}
{{- with $officeDefaults.model }}{{ $_ := set $office $modelKey . }}{{ end }}
{{- with $officeDefaults.effort }}{{ $_ := set $office $effortKey . }}{{ end }}
{{- /* the ChatGPT apps' tools that needn't ask, for Codex agents */}}
{{- if eq $harness "codex" }}{{ with ($values.codex | default dict).allowedAppTools }}{{ $_ := set $office "WSTACK_CODEX_ALLOWED_APP_TOOLS" (toJson .) }}{{ end }}{{ end }}
{{- $own := dict }}
{{- with $agent.model }}{{ $_ := set $own $modelKey . }}{{ end }}
{{- with $agent.effort }}{{ $_ := set $own $effortKey . }}{{ end }}
{{- /* fast mode: the agent's own (true or false) over the office's */}}
{{- if (hasKey $agent "fast" | ternary $agent.fast $values.fast) }}{{ $_ := set $own "WSTACK_FAST" "1" }}{{ end }}
{{- /* the permission mode: the agent's own over the office's (an env WSTACK_PERMISSIONS of the agent's still wins over the office's) */}}
{{- with $values.permissions }}{{ $_ := set $office "WSTACK_PERMISSIONS" . }}{{ end }}
{{- with $agent.permissions }}{{ $_ := set $own "WSTACK_PERMISSIONS" . }}{{ end }}
{{- /* how often a flagged step goes back to the agent first; 0 is a value too */}}
{{- if not (kindIs "invalid" $values.permissionRetries) }}{{ $_ := set $office "WSTACK_PERMISSION_RETRIES" (toString $values.permissionRetries) }}{{ end }}
{{- if not (kindIs "invalid" $agent.permissionRetries) }}{{ $_ := set $own "WSTACK_PERMISSION_RETRIES" (toString $agent.permissionRetries) }}{{ end }}
{{- /* subagents: each key the agent's own over the office's, in its harness's terms */}}
{{- $concurrentKey := ternary "WSTACK_CODEX_SUBAGENTS" "CLAUDE_CODE_MAX_CONCURRENT_SUBAGENTS" (eq $harness "codex") }}
{{- $depthKey := ternary "WSTACK_CODEX_SUBAGENT_DEPTH" "CLAUDE_CODE_MAX_SUBAGENT_SPAWN_DEPTH" (eq $harness "codex") }}
{{- with ($values.subagents | default dict) }}
{{- with .concurrent }}{{ $_ := set $office $concurrentKey (toString .) }}{{ end }}
{{- with .depth }}{{ $_ := set $office $depthKey (toString .) }}{{ end }}
{{- end }}
{{- with ($agent.subagents | default dict) }}
{{- with .concurrent }}{{ $_ := set $own $concurrentKey (toString .) }}{{ end }}
{{- with .depth }}{{ $_ := set $own $depthKey (toString .) }}{{ end }}
{{- end }}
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
