PAPER = k-paper
PAPERS = k-paper k-transducer-compiler uvm
TEX = pdflatex -interaction=nonstopmode

.PHONY: all pdf clean arxiv

all: pdf

pdf: $(addsuffix .pdf,$(PAPERS))

%.pdf: %.tex
	$(TEX) $<
	$(TEX) $<

arxiv: $(PAPER).pdf
	tar -czvf arxiv-submission.tar.gz $(PAPER).tex
	@echo "Created arxiv-submission.tar.gz for arXiv upload"

clean:
	rm -f $(foreach p,$(PAPERS),$(p).aux $(p).log $(p).out $(p).toc $(p).pdf) arxiv-submission.tar.gz
