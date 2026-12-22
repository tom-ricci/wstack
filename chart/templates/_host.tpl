{{/*
How an agent sits on the machine: its devices, its docker, its network, the ports it serves and
what it may use. agents.yaml includes these in blocks of their own.
*/}}

{{/*
One agent's settings for the machine, as JSON: (dict "root" $ "agent" $agent). Each key is the
agent's own when it has it, the office's when not (key by key: an agent's false wins too).
*/}}
{{- define "wstack.host" -}}
{{- $v := .root.Values -}}
{{- $a := .agent -}}
{{- $out := dict "id" $a.id -}}
{{- $od := $v.devices | default dict -}}
{{- $ad := $a.devices | default dict -}}
{{- range $k := list "kvm" "gpu" }}{{ $_ := set $out $k (ternary (index $ad $k) (index $od $k) (hasKey $ad $k) | default false) }}{{ end -}}
{{- $on := $v.network | default dict -}}
{{- $an := $a.network | default dict -}}
{{- range $k := list "coworkers" "lan" }}{{ $_ := set $out $k (ternary (index $an $k) (index $on $k) (hasKey $an $k) | default false) }}{{ end -}}
{{- $_ := set $out "docker" (ternary $a.docker $v.docker (hasKey $a "docker") | default false) -}}
{{- $_ := set $out "blind" (ternary $a.blind ($v.blind | default dict).enabled (hasKey $a "blind") | default false) -}}
{{- $or := $v.resources | default dict -}}
{{- $ar := $a.resources | default dict -}}
{{- range $k := list "cpu" "memory" }}{{ with ternary (index $ar $k) (index $or $k) (hasKey $ar $k) }}{{ $_ := set $out $k (toString .) }}{{ end }}{{ end -}}
{{- $_ := set $out "ports" ($a.ports | default list) -}}
{{- toJson $out -}}
{{- end }}

{{/* Whether any agent has a setting on: (dict "root" $ "key" "docker"). "true" or "". */}}
{{- define "wstack.anyAgent" -}}
{{- $root := .root -}}
{{- $key := .key -}}
{{- range $a := $root.Values.agents | default list }}{{ if index (include "wstack.host" (dict "root" $root "agent" $a) | fromJson) $key }}true{{ end }}{{ end -}}
{{- end }}

{{/* The labels the network rules pick an agent's pod by. */}}
{{- define "wstack.hostLabels" -}}
{{- $h := include "wstack.host" . | fromJson -}}
wstack/coworkers: {{ $h.coworkers | quote }}
wstack/lan: {{ $h.lan | quote }}
wstack/blind: {{ $h.blind | quote }}
{{- $logs := .root.Values.logs | default dict }}
{{- if and $logs.enabled (has $h.id ($logs.readers | default list)) }}
wstack/reads-logs: "true"
{{- end }}
{{- end }}

{{/* The agent pod's own fields: its priority, its user namespace (with docker), its runtime (with a GPU). */}}
{{- define "wstack.hostPod" -}}
{{- $h := include "wstack.host" . | fromJson -}}
priorityClassName: wstack-agent
{{- if $h.docker }}
# a user namespace of the pod's own: root in it (the docker daemon's) is nobody on the node
hostUsers: false
{{- end }}
{{- if $h.gpu }}{{ with ((.root.Values.devicePlugins | default dict).gpu | default dict).runtimeClassName }}
runtimeClassName: {{ . }}
{{- end }}{{ end }}
{{- end }}

{{/* The agent container's environment for its machine (list items, maybe none). */}}
{{- define "wstack.hostEnv" -}}
{{- $h := include "wstack.host" . | fromJson -}}
{{- if $h.docker }}
- name: DOCKER_HOST
  value: unix:///run/docker/docker.sock
{{- end }}
{{- $env := merge (dict) (.agent.env | default dict) (.root.Values.env | default dict) -}}
{{- if and $h.gpu (not (hasKey $env "NVIDIA_DRIVER_CAPABILITIES")) }}
# everything the driver offers: compute, and graphics and video for rendering
- name: NVIDIA_DRIVER_CAPABILITIES
  value: all
{{- end }}
{{- end }}

{{/*
What a container of an agent's pod may use: a small request, so an agent reserves next to nothing,
and the agent's caps, if it has any. (dict "host" $h "devices" true) adds the agent's devices.
*/}}
{{- define "wstack.agentResources" -}}
{{- $h := .host -}}
resources:
  requests:
    cpu: 10m
    memory: 64Mi
  {{- if or $h.cpu $h.memory (and .devices (or $h.kvm $h.gpu)) }}
  limits:
    {{- with $h.cpu }}
    cpu: {{ . | quote }}
    {{- end }}
    {{- with $h.memory }}
    memory: {{ . | quote }}
    {{- end }}
    {{- if .devices }}
    {{- if $h.kvm }}
    # /dev/kvm, from the kvm device plugin (shared)
    devic.es/kvm: 1
    {{- end }}
    {{- if $h.gpu }}
    # a time slice of a GPU, from the NVIDIA device plugin
    nvidia.com/gpu: 1
    {{- end }}
    {{- end }}
  {{- end }}
{{- end }}

{{/* The agent container's ports and resources. */}}
{{- define "wstack.hostContainer" -}}
{{- $h := include "wstack.host" . | fromJson -}}
{{- with $h.ports }}
ports:
  {{- range . }}
  - containerPort: {{ .port }}
    protocol: {{ .protocol | default "TCP" }}
  {{- end }}
{{- end }}
{{ include "wstack.agentResources" (dict "host" $h "devices" true) }}
{{- end }}

{{/* The agent container's mounts for its machine (list items, maybe none). */}}
{{- define "wstack.hostMounts" -}}
{{- $h := include "wstack.host" . | fromJson -}}
{{- if $h.docker }}
# the docker daemon's socket (DOCKER_HOST)
- name: docker-socket
  mountPath: /run/docker
{{- end }}
{{- end }}

{{/*
The docker daemon beside the agent (a list item, maybe none): dockerd as root of the pod's user
namespace, which is an unprivileged uid on the node. Privileged means privileged over that
namespace only: the daemon makes namespaces, mounts and its own network in it. It starts as dockerd
itself, not the image's entrypoint, which wants a cgroup of its own a user namespace doesn't get,
and with a runc that leaves out each container's cgroup (docker.yaml): its containers have no
limits of their own, and the pod's hold for all of them. Rootless
docker can't run here at all: its newuidmap needs file capabilities, which a user namespace's
idmapped image doesn't carry. Its socket is in a folder only the two containers share, and belongs
to the agent's group (1500), so only the agent uses it.
*/}}
{{- define "wstack.dockerSidecar" -}}
{{- $h := include "wstack.host" . | fromJson -}}
{{- if $h.docker }}
- name: docker
  image: {{ .root.Values.dockerImage | quote }}
  imagePullPolicy: IfNotPresent
  # dockerd itself: no TCP port, only this socket
  command: [dockerd, --host=unix:///socket/docker.sock, --group=1500]
  # root of the pod's user namespace, which the pod's own user (1500, never root) would otherwise be
  securityContext:
    privileged: true
    runAsUser: 0
    runAsGroup: 0
    runAsNonRoot: false
  env:
    # runc without cgroup paths (docker.yaml) before the image's own
    - name: PATH
      value: /opt/wstack-docker:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin
  {{- include "wstack.agentResources" (dict "host" $h "devices" false) | nindent 2 }}
  volumeMounts:
    - name: docker-runc
      mountPath: /opt/wstack-docker
      readOnly: true
    - name: docker-socket
      mountPath: /socket
    # images and containers; they go with the pod
    - name: docker-data
      mountPath: /var/lib/docker
    # the agent's home and /shared at the same paths, so `docker run -v ~/work:/work` (or
    # -v /shared/x:/x) finds the agent's files
    - name: home
      mountPath: /home/claude
    - name: shared
      mountPath: /shared
{{- end }}
{{- end }}

{{/* The volumes the machine's parts need (list items, maybe none). */}}
{{- define "wstack.hostVolumes" -}}
{{- $h := include "wstack.host" . | fromJson -}}
{{- if $h.docker }}
- name: docker-socket
  emptyDir: {}
- name: docker-data
  emptyDir: {}
- name: docker-runc
  configMap:
    name: docker-runc
    # 0755, written in decimal: YAML parsers differ on a leading 0
    defaultMode: 493
{{- end }}
{{- end }}

{{/*
What one of the office's essential parts may use: requests equal to limits, so it is Guaranteed
(the last thing the node takes memory from): (dict "root" $ "part" "manager").
*/}}
{{- define "wstack.essential" -}}
{{- $size := index (.root.Values.essentials | default dict) .part | default dict -}}
resources:
  requests:
    cpu: {{ $size.cpu | quote }}
    memory: {{ $size.memory | quote }}
  limits:
    cpu: {{ $size.cpu | quote }}
    memory: {{ $size.memory | quote }}
{{- end }}

{{/*
A model service's way out (env list items): the egress proxy, which lets through
api.anthropic.com and nothing else, and no traffic Claude Code could do without. Its pod also
carries the label wstack/egress: anthropic (egress.yaml's rules pick it by that).
*/}}
{{- define "wstack.anthropicEgress" -}}
- name: HTTPS_PROXY
  value: http://egress-proxy.{{ .Release.Namespace }}.svc:3128
- name: CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC
  value: "1"
{{- end }}
