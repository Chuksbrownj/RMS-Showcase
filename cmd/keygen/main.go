package main

import (
	"flag"
	"fmt"
	"os"

	"github.com/officialmsc/rms/internal/license"
)

func main() {
	client := flag.String("client", "UJ Kitchen & Bar", "Client or Venue name")
	licType := flag.String("type", "LIFETIME", "License type: LIFETIME or TRIAL")
	days := flag.Int("days", 7, "Trial duration in days (if TRIAL)")
	count := flag.Int("count", 1, "Number of keys to generate")
	flag.Parse()

	t := license.TypeLifetime
	if *licType == "TRIAL" {
		t = license.TypeTrial
	}

	fmt.Println("================================================================================")
	fmt.Printf("RMS LICENSE KEY GENERATOR (Official MSC Inc.)\n")
	fmt.Println("================================================================================")
	fmt.Printf("Client / Venue: %s\n", *client)
	fmt.Printf("License Tier:   %s\n", t)
	if t == license.TypeTrial {
		fmt.Printf("Duration:       %d Days\n", *days)
	} else {
		fmt.Printf("Duration:       Lifetime (Unlimited)\n")
	}
	fmt.Println("--------------------------------------------------------------------------------")

	for i := 1; i <= *count; i++ {
		key, err := license.GenerateKey(*client, t, *days)
		if err != nil {
			fmt.Fprintf(os.Stderr, "Error generating key: %v\n", err)
			os.Exit(1)
		}
		if *count > 1 {
			fmt.Printf("[%d] %s\n", i, key)
		} else {
			fmt.Printf("Key: %s\n", key)
		}
	}
	fmt.Println("================================================================================")
}
