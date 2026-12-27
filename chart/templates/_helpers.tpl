{{/* The labels every object of a component carries: (dict "role" "agent" "id" "ada"). */}}
{{- define "wstack.labels" -}}
app.kubernetes.io/part-of: wstack
wstack/role: {{ .role }}
{{- with .id }}
wstack/agent: {{ . }}
{{- end }}
{{- end }}

{{/*
One agent's harness config, as JSON: (dict "root" $ "agent" $agent). It is the agent's mailbox in the
post office, and the agent's own config adds where the post office is.
*/}}
{{- define "wstack.harness" -}}
{{- $values := .root.Values -}}
{{- $agent := .agent -}}
{{- $others := list -}}
{{- /* the bot ids left out, the manager reads from the tokens */ -}}
{{- range $values.agents }}{{ if and (ne .id $agent.id) .botId }}{{ $others = append $others .botId }}{{ end }}{{ end -}}
{{- $channels := $values.channels | default list -}}
{{- with $values.paperCuts }}{{ $channels = append $channels . }}{{ end -}}
{{- $config := dict
  "admins" ($values.admins | default list)
  "members" ($values.members | default list)
  "memberRoles" ($values.memberRoles | default list)
  "agents" $others
  "servers" ($values.servers | default list)
  "channels" (ternary $channels list (gt (len ($values.channels | default list)) 0))
  "router" (printf "http://manager.%s.svc:8765" .root.Release.Namespace)
-}}
{{- with $values.paperCuts }}{{ $_ := set $config "paperCuts" . }}{{ end -}}
{{- /* the channels that are the office bot's alone: agents read them, and mark or pass on what is there */ -}}
{{- $readOnly := list -}}
{{- with ($values.bot | default dict).announcements }}{{ $readOnly = append $readOnly . }}{{ end -}}
{{- with (($values.programs | default dict).airlock | default dict) }}{{ if and .enabled .channel }}{{ $readOnly = append $readOnly .channel }}{{ end }}{{ end -}}
{{- with $readOnly }}{{ $_ := set $config "readOnly" . }}{{ end -}}
{{- range $key := list "timing" "features" "reactions" "intents" }}{{ with index $values $key }}{{ $_ := set $config $key . }}{{ end }}{{ end -}}
{{- toJson $config -}}
{{- end }}
