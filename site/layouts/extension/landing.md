{{- $labels := .Parent.Params -}}
{{- $group := index (where $labels.groups "target" .Params.package.targets) 0 -}}
{{ .RawContent }}

---

{{ .Params.package.author }} · {{ $group.name }} · v{{ .Params.package.version }}

[{{ $labels.download }} · {{ .Params.size }}]({{ .Params.download }})

SHA-256 `{{ .Params.package.sha256 }}`

[{{ $labels.guide_label }}]({{ $labels.guide }}) · [{{ .Parent.Title }}]({{ .Parent.Permalink }})
