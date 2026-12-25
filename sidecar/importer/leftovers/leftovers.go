// Package leftovers removes what an import may have left on the sidecar's disk.
// Nothing of a person's file stays there after the import that read it.
package leftovers

import (
	"errors"
	"io/fs"
	"log"
	"os"
	"path/filepath"

	"retrospend-sidecar/importer/failure"
)

// The caches of older versions, which kept what an import learned for every
// later one, of anybody: titles, places and categories by merchant, and how to
// read a file by its first line. Each had a setting for its path, read now only
// to find the file.
var oldCaches = []struct{ setting, name string }{
	{"ENRICHMENT_CACHE_PATH", "enrichment_cache.json"},
	{"SCHEMA_CACHE_PATH", "schema_cache.json"},
}

// Where they were by default: under the working directory, which was /app once.
var oldCacheDirs = []string{"data", "/app/data"}

// tempName is this process's own folder in the temporary directory.
const tempName = "retrospend-sidecar"

// Clear deletes the old cache files and what an import cut off by a crash left,
// and gives this process a temporary folder of its own, so the next start knows
// what to delete. Call it once at start, before anything is served; after an
// error no file may be read.
func Clear() error {
	for _, cache := range oldCaches {
		paths := []string{os.Getenv(cache.setting)}
		for _, dir := range oldCacheDirs {
			paths = append(paths, filepath.Join(dir, cache.name))
		}
		for _, path := range paths {
			if path == "" {
				continue
			}
			if err := erase(path); err != nil {
				return err
			}
		}
	}
	return ownTempDir()
}

// erase empties a regular file and removes it. Emptied first, because a file
// mounted by itself cannot be removed, and a link's own file would stay.
func erase(path string) error {
	info, err := os.Stat(path)
	if errors.Is(err, fs.ErrNotExist) {
		return nil
	}
	if err != nil {
		return err
	}
	if !info.Mode().IsRegular() {
		log.Printf("Warning: %s is not a file, left as it is", filepath.Base(path))
		return nil
	}
	if err := os.Truncate(path, 0); err != nil {
		return err
	}
	if err := os.Remove(path); err != nil {
		log.Printf("Warning: an old import cache was emptied and could not be removed (%s)", failure.Name(err))
		return nil
	}
	log.Println("Deleted an import cache of an older version")
	return nil
}

func ownTempDir() error {
	dir := filepath.Join(os.TempDir(), tempName)
	if err := os.RemoveAll(dir); err != nil {
		return err
	}
	if err := os.Mkdir(dir, 0o700); err != nil {
		return err
	}
	// The multipart reader and os.CreateTemp both go by it.
	return os.Setenv("TMPDIR", dir)
}
