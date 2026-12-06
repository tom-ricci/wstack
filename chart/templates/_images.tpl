{{/*
The image of one of the office's own parts: (dict "root" $ "part" "agent" "image" <a value that
names it whole>). That value when it is set, else <images.registry>/wstack-<part>:<images.tag>, the
tag being the chart's appVersion when empty, so a published chart pulls the images of its release.
*/}}
{{- define "wstack.image" -}}
{{- $images := .root.Values.images | default dict -}}
{{- $name := printf "wstack-%s:%s" .part ($images.tag | default .root.Chart.AppVersion) -}}
{{- with $images.registry }}{{ $name = printf "%s/%s" (trimSuffix "/" .) $name }}{{ end -}}
{{- .image | default $name -}}
{{- end }}
