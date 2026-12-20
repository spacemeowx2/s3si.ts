// Tiny S3SI_FFMPEG adapter used by verify/live-journey.ts. A compiled adapter
// also works on Windows, where Deno.Command cannot directly run shell scripts.
// Pass the entire production filter graph and pipe format through unchanged.
package main

import (
	"context"
	"log"
	"os"
	"os/exec"
	"slices"
	"time"
)

func main() {
	args := os.Args[1:]
	input := slices.Index(args, "-i")
	filter := slices.Index(args, "-filter_complex")
	if input < 0 || filter != input+2 || filter >= len(args) {
		log.Fatal("unexpected camera options")
	}
	switch args[input+1] {
	case "s3si-fixture", "video=s3si-fixture", "s3si-fixture:none":
	default:
		log.Fatal("refusing an actual device or recording")
	}
	ctx, cancel := context.WithTimeout(context.Background(), 18*time.Second)
	defer cancel()
	// Let the browser join the real server before the short sample starts.
	for {
		if _, err := os.Stat(os.Getenv("S3SI_FIXTURE_START")); err == nil {
			break
		}
		if ctx.Err() != nil {
			log.Fatal("no browser connected")
		}
		time.Sleep(20 * time.Millisecond)
	}
	prefix := []string{"-hide_banner", "-loglevel", "warning", "-nostdin", "-re", "-i", os.Getenv("S3SI_FIXTURE_CLIP")}
	cmd := exec.CommandContext(ctx, os.Getenv("S3SI_FIXTURE_FFMPEG"), append(prefix, args[filter:]...)...)
	cmd.Stdout, cmd.Stderr = os.Stdout, os.Stderr
	if err := cmd.Run(); err != nil {
		log.Fatal(err)
	}
}
