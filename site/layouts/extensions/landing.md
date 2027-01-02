# {{ .Title }}

{{ .Description }} [{{ .Params.guide_label }}]({{ .Params.guide }})
{{ range .Params.groups }}
## {{ .name }}
{{ range where $.RegularPages "Params.package.targets" .target }}
- [{{ .Title }} v{{ .Params.package.version }}]({{ .Permalink }}) — {{ .Description }} [{{ $.Params.download }}]({{ .Params.download }})
{{- end }}
{{ end }}
