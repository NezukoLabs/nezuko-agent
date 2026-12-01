# 打电话测速用的测试录音：用 Windows 自带的中文语音（Microsoft Huihui，免费）把 call-sentences.json 里的 20 句念成 16 kHz 单声道 WAV，
# 存到 -Out 指定的文件夹（01.wav … 20.wav）。每句前面留 0.5 秒、后面留 0.8 秒安静，和打电话时交给识别的一段一样（开口前多录一点、说完安静 0.8 秒才算完），
# 所以最短的“嗯好”也有 2 秒多，长的 5 秒左右。只在测速和验收时用，不进安装包。
# 用法：powershell -ExecutionPolicy Bypass -File test\eval\call-voices.ps1 -Out test\tmp\call-bench\audio
param([Parameter(Mandatory = $true)][string]$Out)
Add-Type -AssemblyName System.Speech
$here = Split-Path -Parent $MyInvocation.MyCommand.Path
$sentences = Get-Content -Raw -Encoding UTF8 (Join-Path $here 'call-sentences.json') | ConvertFrom-Json
New-Item -ItemType Directory -Force -Path $Out | Out-Null
$synth = New-Object System.Speech.Synthesis.SpeechSynthesizer
$voice = $synth.GetInstalledVoices() | Where-Object { $_.VoiceInfo.Culture.Name -eq 'zh-CN' -and $_.Enabled } | Select-Object -First 1
if (-not $voice) { throw '这台电脑没有中文的语音合成声音。' }
$synth.SelectVoice($voice.VoiceInfo.Name)
$synth.Rate = -1
$format = New-Object System.Speech.AudioFormat.SpeechAudioFormatInfo(16000, [System.Speech.AudioFormat.AudioBitsPerSample]::Sixteen, [System.Speech.AudioFormat.AudioChannel]::Mono)
$index = 0
foreach ($text in $sentences) {
  $index++
  $file = Join-Path $Out ('{0:D2}.wav' -f $index)
  $prompt = New-Object System.Speech.Synthesis.PromptBuilder([System.Globalization.CultureInfo]::GetCultureInfo('zh-CN'))
  $prompt.AppendBreak([TimeSpan]::FromMilliseconds(500))
  $prompt.AppendText($text)
  $prompt.AppendBreak([TimeSpan]::FromMilliseconds(800))
  $synth.SetOutputToWaveFile($file, $format)
  $synth.Speak($prompt)
  $synth.SetOutputToNull()
}
$synth.Dispose()
Write-Output ("{0} 句，用 {1}" -f $index, $voice.VoiceInfo.Name)
