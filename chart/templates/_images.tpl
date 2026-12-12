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

{{/*
How the office's own images are pulled: images.pullPolicy, IfNotPresent by default. Never, for
images loaded into the node and in no registry: a pod then waits for its image to be loaded instead
of trying a registry first (with k3s loading its images, a pod that asked a registry before its
image was in was found to never start). ($)
*/}}
{{- define "wstack.pullPolicy" -}}
{{- (.Values.images | default dict).pullPolicy | default "IfNotPresent" -}}
{{- end }}
