//! Correcteur orthographique de Marginalia : `spellbook` (compatible Hunspell) exposé en
//! WebAssembly par une petite ABI C (pas de wasm-bindgen : seul `cargo` est nécessaire).
//!
//! Les chaînes passent en UTF-8 dans la mémoire linéaire : le JS réserve un tampon avec
//! `ms_alloc`, y écrit les octets, appelle la fonction, puis libère avec `ms_free`.
//! Les suggestions sont rendues dans un tampon de sortie (mots séparés par '\n') lu via
//! `ms_out_ptr` / `ms_out_len`.

use spellbook::Dictionary;
use std::cell::RefCell;

thread_local! {
    static DICT: RefCell<Option<Dictionary>> = const { RefCell::new(None) };
    static OUT: RefCell<Vec<u8>> = const { RefCell::new(Vec::new()) };
}

/// Pannes simulées (tests seulement) : panique pendant que le dictionnaire est emprunté, comme le ferait
/// un bogue du moteur ; l'instance reste ensuite inutilisable (RefCell déjà emprunté).
#[cfg(feature = "fault-injection")]
fn fault(hit: bool) {
    if hit {
        DICT.with(|c| {
            let _b = c.borrow_mut();
            panic!("panne simulée");
        });
    }
}
#[cfg(not(feature = "fault-injection"))]
#[inline(always)]
fn fault(_: bool) {}

/// Longueur maximale d'un mot vérifié ou ajouté (octets UTF-8) : au-delà, réponse immédiate.
const MAX_WORD_BYTES: usize = 360;

fn str_from<'a>(ptr: *const u8, len: usize) -> Option<&'a str> {
    if len == 0 {
        return Some("");
    }
    if ptr.is_null() {
        return None;
    }
    // SAFETY : le tampon a été réservé par `ms_alloc` et rempli par l'appelant (len octets).
    let bytes = unsafe { std::slice::from_raw_parts(ptr, len) };
    std::str::from_utf8(bytes).ok()
}

#[no_mangle]
pub extern "C" fn ms_alloc(len: usize) -> *mut u8 {
    let mut v = Vec::<u8>::with_capacity(len.max(1));
    let p = v.as_mut_ptr();
    std::mem::forget(v);
    p
}

#[no_mangle]
pub extern "C" fn ms_free(ptr: *mut u8, len: usize) {
    if ptr.is_null() {
        return;
    }
    // SAFETY : `ptr` vient de `ms_alloc(len)`.
    unsafe { drop(Vec::from_raw_parts(ptr, 0, len.max(1))) };
}

/// Charge le dictionnaire. 0 = prêt, 1 = UTF-8 invalide, 2 = dictionnaire refusé.
#[no_mangle]
pub extern "C" fn ms_init(aff: *const u8, aff_len: usize, dic: *const u8, dic_len: usize) -> i32 {
    let (Some(aff), Some(dic)) = (str_from(aff, aff_len), str_from(dic, dic_len)) else {
        return 1;
    };
    match Dictionary::new(aff, dic) {
        Ok(d) => {
            DICT.with(|c| *c.borrow_mut() = Some(d));
            0
        }
        Err(_) => 2,
    }
}

/// 1 = mot correct, 0 = inconnu, -1 = correcteur non chargé.
#[no_mangle]
pub extern "C" fn ms_check(ptr: *const u8, len: usize) -> i32 {
    let Some(w) = str_from(ptr, len) else { return 0 };
    if w.len() > MAX_WORD_BYTES {
        return 0;
    }
    fault(cfg!(feature = "fault-injection") && w.starts_with("zzcrash")); hang(cfg!(feature = "fault-injection") && w.starts_with("zzboucle"));
    DICT.with(|c| match c.borrow().as_ref() {
        Some(d) => d.check(w) as i32,
        None => -1,
    })
}

/// Calcule les suggestions ; renvoie leur nombre (-1 si non chargé). Résultat dans le tampon de sortie.
#[no_mangle]
pub extern "C" fn ms_suggest(ptr: *const u8, len: usize) -> i32 {
    let Some(w) = str_from(ptr, len) else { return 0 };
    fault(cfg!(feature = "fault-injection") && w.starts_with("zzpiege")); hang(cfg!(feature = "fault-injection") && w.starts_with("zzsansfin"));
    let mut list = Vec::new();
    let ok = DICT.with(|c| match c.borrow().as_ref() {
        Some(d) => {
            if w.len() <= MAX_WORD_BYTES {
                d.suggest(w, &mut list);
            }
            true
        }
        None => false,
    });
    if !ok {
        return -1;
    }
    OUT.with(|o| {
        let mut o = o.borrow_mut();
        o.clear();
        for (i, s) in list.iter().enumerate() {
            if i > 0 {
                o.push(b'\n');
            }
            o.extend_from_slice(s.as_bytes());
        }
    });
    list.len() as i32
}

#[no_mangle]
pub extern "C" fn ms_out_ptr() -> *const u8 {
    OUT.with(|o| o.borrow().as_ptr())
}

#[no_mangle]
pub extern "C" fn ms_out_len() -> usize {
    OUT.with(|o| o.borrow().len())
}

/// Échappe un mot pour `Dictionary::add` (syntaxe d'une ligne .dic) : « / » protégé (« \/ »).
/// Refusés : mot vide, trop long, avec espace ou barre oblique inverse (jamais produits par le
/// découpage de core.ts ; spellbook ne sait pas rendre « \ » littéral).
fn dic_line(word: &str) -> Option<String> {
    if word.is_empty() || word.len() > MAX_WORD_BYTES || word.chars().any(|c| c.is_whitespace() || c == '\\') {
        return None;
    }
    Some(word.replace('/', "\\/"))
}

/// Ajoute un mot (sans drapeaux d'affixes, comme `nspell.add(mot)`). 1 = ajouté, 0 = refusé.
#[no_mangle]
pub extern "C" fn ms_add(ptr: *const u8, len: usize) -> i32 {
    let Some(line) = str_from(ptr, len).and_then(dic_line) else { return 0 };
    fault(cfg!(feature = "fault-injection") && line == "zzpoison");
    DICT.with(|c| match c.borrow_mut().as_mut() {
        Some(d) => d.add(&line).is_ok() as i32,
        None => 0,
    })
}

// Pas de retrait de mot : `Dictionary::remove_stem` ne défait pas un ajout, il marque le radical
// comme interdit (le mot du dictionnaire et toutes ses formes deviendraient fautifs).

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn echappement_dic() {
        assert_eq!(dic_line("a/b").as_deref(), Some("a\\/b"));
        assert_eq!(dic_line("deux mots"), None);
        assert_eq!(dic_line("x\\y"), None);
        assert_eq!(dic_line(""), None);
    }

    #[test]
    fn pointeur_nul_longueur_nulle() {
        assert_eq!(str_from(std::ptr::null(), 0), Some(""));
        assert_eq!(str_from(std::ptr::null(), 3), None);
        assert_eq!(ms_check(std::ptr::null(), 0), -1);
    }
}

// En fin de fichier (et appels sur les lignes existantes) : les numéros de ligne du .wasm livré ne bougent pas.
/// Boucle sans fin simulée (tests seulement) : le module ne rend plus la main, comme le ferait un bogue du
/// moteur ; seul l'arrêt du worker par le client (délai sans réponse) en sort.
#[cfg(feature = "fault-injection")]
fn hang(hit: bool) {
    if hit {
        loop {
            core::hint::spin_loop();
        }
    }
}
#[cfg(not(feature = "fault-injection"))]
#[inline(always)]
fn hang(_: bool) {}
