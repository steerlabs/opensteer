require "json"

package = JSON.parse(File.read(File.join(__dir__, "package.json")))
new_arch_enabled = ENV["RCT_NEW_ARCH_ENABLED"] != "0"

Pod::Spec.new do |s|
  s.name = "OpensteerSelectableText"
  s.version = package["version"]
  s.summary = "Native word- and character-selectable text for Opensteer mobile."
  s.description = "Fabric-backed UITextView component enabling native word and character selection on iOS."
  s.homepage = "https://opensteer.com"
  s.license = { :type => "MIT", :file => "LICENSE" }
  s.author = { "Opensteer" => "hello@opensteer.com" }
  s.platforms = { :ios => min_ios_version_supported }
  s.source = { :path => "." }
  s.source_files = "ios/**/*.{h,m,mm,cpp}"
  s.exclude_files = "ios/generated/**/*"

  install_modules_dependencies(s)

  if ENV["USE_FRAMEWORKS"] != nil && new_arch_enabled
    add_dependency(s, "React-FabricComponents", :additional_framework_paths => [
      "react/renderer/textlayoutmanager/platform/ios",
    ])
  end
end
