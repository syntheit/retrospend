Pod::Spec.new do |s|
  s.name           = 'ThisPhone'
  s.version        = '0.1.0'
  s.summary        = 'Small files that stay out of every backup of the phone.'
  s.description    = 'Keeps text in a folder of Application Support that is excluded from backups.'
  s.license        = 'MIT'
  s.author         = 'Retrospend'
  s.homepage       = 'https://retrospend.app'
  s.platforms      = { :ios => '16.4' }
  s.source         = { git: '' }
  s.static_framework = true

  s.dependency 'ExpoModulesCore'

  s.source_files = "**/*.{h,m,swift}"
  s.pod_target_xcconfig = {
    'DEFINES_MODULE' => 'YES',
    'SWIFT_COMPILATION_MODE' => 'wholemodule'
  }
end
