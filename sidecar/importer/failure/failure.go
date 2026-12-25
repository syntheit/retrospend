// Package failure names an error for a log without its text. An error of an
// import can quote the person's file: a JSON decoder prints the number it could
// not read, pdftotext the part of the document it failed on.
package failure

import (
	"errors"
	"fmt"
)

// Status is an HTTP service that answered with a status it should not have.
type Status struct {
	Service string
	Status  int
}

func (s *Status) Error() string {
	return fmt.Sprintf("%s API failed with status %d", s.Service, s.Status)
}

// Code is what may be logged of an error: a service with its status, or the
// type of the error at the root of the chain. Never a message.
func Code(err error) string {
	var status *Status
	if errors.As(err, &status) {
		return fmt.Sprintf("%s status %d", status.Service, status.Status)
	}
	for {
		next := errors.Unwrap(err)
		if next == nil {
			return fmt.Sprintf("%T", err)
		}
		err = next
	}
}
