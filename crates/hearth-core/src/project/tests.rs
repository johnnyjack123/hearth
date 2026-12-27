#![allow(clippy::disallowed_methods, clippy::disallowed_types)] // fsguard: allow(tests set up folders around the guard)

use super::*;

#[test]
fn validates_names() {
    assert!(ProjectName::new("hearth").is_ok());
    assert!(ProjectName::new("a1").is_ok());
    for bad in ["", "-x", "Foo", "a_b", "a.b", "ä", &"a".repeat(41)] {
        assert!(ProjectName::new(bad).is_err(), "{bad:?} accepted");
    }
}

#[test]
fn derives_names_from_folders() {
    let derive = |s: &str| ProjectName::derive(Path::new(s)).0;
    #[cfg(windows)]
    assert_eq!(derive(r"C:\Projekte\llm_harness"), "llm-harness");
    assert_eq!(derive("/home/x/llm_harness"), "llm-harness");
    assert_eq!(derive("/x/My Cool.App"), "my-cool-app");
    assert_eq!(derive("/x/Übungen Größe"), "uebungen-groesse");
    assert_eq!(derive("/x/__weird__"), "weird");
    assert_eq!(derive("/x/日本"), "project");
    assert_eq!(derive("/"), "project");
    let long = derive(&format!("/x/{}-b", "a".repeat(39)));
    assert_eq!(long, "a".repeat(39));
    for name in ["/x/a-b", "/x/My Cool.App", "/x/Übungen"] {
        assert!(ProjectName::new(&derive(name)).is_ok());
    }
}

#[test]
fn slugs_from_typed_names() {
    let slug = |s: &str| ProjectName::slug(s).0;
    assert_eq!(slug("Mein Projekt"), "mein-projekt");
    assert_eq!(slug("Kaffee-Röster 2"), "kaffee-roester-2");
    assert_eq!(slug("shop"), "shop");
    assert_eq!(slug("  "), "project");
}

#[test]
fn suffixes_stay_within_limits() {
    let long = ProjectName::new(&"a".repeat(40)).unwrap();
    let suffixed = long.with_suffix(12);
    assert_eq!(suffixed.0.len(), 40);
    assert!(suffixed.0.ends_with("-12"));
    assert_eq!(ProjectName::new("foo").unwrap().with_suffix(2).0, "foo-2");
}

#[test]
fn derived_resource_names_are_valid() {
    let name = ProjectName::new(&"a".repeat(40)).unwrap();
    for resource in [
        name.instance(),
        name.network(),
        name.gateway(),
        name.installer(),
        name.workspace_volume(),
        name.home_volume(),
    ] {
        crate::provider::validate_resource_name("x", &resource).unwrap();
    }
    assert_eq!(name.agent_branch(), format!("agent/{}", "a".repeat(40)));
}

#[test]
fn finds_repo_root() {
    let dir = crate::files::testing::test_dir();
    let nested = dir.path().join("src").join("deep");
    std::fs::create_dir_all(&nested).unwrap();
    assert_eq!(find_repo_root(&nested), None);
    std::fs::create_dir(dir.path().join(".git")).unwrap();
    assert_eq!(find_repo_root(&nested).as_deref(), Some(dir.path()));
}
