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

{{/* Whether the post office holds Discord (on unless postOffice: false). */}}
{{- define "switchboard.postOffice" -}}
{{- if hasKey .Values "postOffice" }}{{ .Values.postOffice }}{{ else }}true{{ end -}}
{{- end }}

{{/*
One agent's harness config, as JSON: (dict "root" $ "agent" $agent). With the post office, the same
config is the agent's desk in the manager, and the agent's own config adds where the post office is.
*/}}
{{- define "switchboard.harness" -}}
{{- $values := .root.Values -}}
{{- $agent := .agent -}}
{{- $others := list -}}
{{- range $values.agents }}{{ if ne .id $agent.id }}{{ $others = append $others .botId }}{{ end }}{{ end -}}
{{- $config := dict
  "admins" ($values.admins | default list)
  "members" ($values.members | default list)
  "agents" $others
  "servers" ($values.servers | default list)
  "channels" ($values.channels | default list)
  "router" (printf "http://manager.%s.svc:8765" .root.Release.Namespace)
-}}
{{- with $values.timing }}{{ $_ := set $config "timing" . }}{{ end -}}
{{- with $values.features }}{{ $_ := set $config "features" . }}{{ end -}}
{{- toJson $config -}}
{{- end }}
