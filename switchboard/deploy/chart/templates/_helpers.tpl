{{/* The labels every object of a component carries: (dict "role" "agent" "id" "ada"). */}}
{{- define "switchboard.labels" -}}
app.kubernetes.io/part-of: switchboard
switchboard/role: {{ .role }}
{{- with .id }}
switchboard/agent: {{ . }}
{{- end }}
{{- end }}

{{/* router.reading defaults to true, so it can't go through `default` (false is empty to it). */}}
{{- define "switchboard.reading" -}}
{{- $router := .Values.router | default dict -}}
{{- if hasKey $router "reading" }}{{ $router.reading }}{{ else }}true{{ end -}}
{{- end }}
